import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { ApprovalService, approvalFingerprint } from './approval.js';

const MAX_PROJECT_CONTEXT_BYTES = 32 * 1024;
// Accept UTF-16LE/BE legacy JSON as well as UTF-8. Some Windows tools write
// JSON as UTF-16 by default, which otherwise appears as NUL bytes when read
// as UTF-8. The decoded context is still subject to the 32 KiB UTF-8 limit.
const MAX_PERSISTED_BYTES = MAX_PROJECT_CONTEXT_BYTES * 2 + 4 * 1024;

const persistedContextSchema = z.object({
  version: z.literal(1),
  workspaceRoot: z.string().min(1),
  updatedAt: z.string().datetime().nullable(),
  content: z.string(),
}).strict();

export const projectContextOutputSchema = z.object({
  content: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  updatedAt: z.string().datetime().nullable(),
});

export const updateProjectContextInputSchema = z.object({
  content: z.string().max(MAX_PROJECT_CONTEXT_BYTES),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
});

type PersistedProjectContext = z.infer<typeof persistedContextSchema>;
type ProjectContextOutput = z.infer<typeof projectContextOutputSchema>;

const secretPatterns: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i, label: 'private key material' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key ID' },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, label: 'GitHub token' },
  { pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/, label: 'Stripe secret key' },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/, label: 'Google API key' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: 'Slack token' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: 'JWT-like credential' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i, label: 'Bearer token' },
  { pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:[^@\s/]{8,}@/i, label: 'credential-bearing connection string' },
  { pattern: /\b[A-Z0-9_]*(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret)[A-Z0-9_]*\s*[:=]\s*["']?([^\s"'\x60]{8,})/i, label: 'credential assignment' },
];

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function decodePersistedContext(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    if ((bytes.length - 2) % 2 !== 0) {
      throw new Error('The saved project context has an incomplete UTF-16LE code unit. The original file was left untouched.');
    }
    return bytes.subarray(2).toString('utf16le');
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    if ((bytes.length - 2) % 2 !== 0) {
      throw new Error('The saved project context has an incomplete UTF-16BE code unit. The original file was left untouched.');
    }
    const body = Buffer.from(bytes.subarray(2));
    body.swap16();
    return body.toString('utf16le');
  }

  // Also recognize BOM-less UTF-16 JSON objects, but do not guess for
  // arbitrary binary files.
  if (bytes.length >= 2 && bytes[0] === 0x7b && bytes[1] === 0x00) {
    if (bytes.length % 2 !== 0) throw new Error('The saved project context has an incomplete UTF-16LE code unit. The original file was left untouched.');
    return bytes.toString('utf16le');
  }
  if (bytes.length >= 2 && bytes[0] === 0x00 && bytes[1] === 0x7b) {
    if (bytes.length % 2 !== 0) throw new Error('The saved project context has an incomplete UTF-16BE code unit. The original file was left untouched.');
    const body = Buffer.from(bytes);
    body.swap16();
    return body.toString('utf16le');
  }

  if (bytes.includes(0)) {
    throw new Error('The saved project context contains NUL bytes or an unsupported encoding. The original state file was left untouched; back it up before repairing or removing it locally.');
  }
  const utf8 = bytes.toString('utf8');
  return utf8.startsWith('\uFEFF') ? utf8.slice(1) : utf8;
}

function validateContent(content: string): number {
  if (content.includes('\0')) throw new Error('Project context cannot contain NUL characters.');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_PROJECT_CONTEXT_BYTES) {
    throw new Error('Project context exceeds the 32 KiB / 32,768-byte limit.');
  }

  for (const entry of secretPatterns) {
    if (entry.pattern.test(content)) {
      throw new Error(`Project context appears to contain ${entry.label}. Remove credentials and store only non-secret project notes.`);
    }
  }
  return bytes;
}

function emptyContext(): PersistedProjectContext {
  return {
    version: 1,
    workspaceRoot: '',
    updatedAt: null,
    content: '',
  };
}

/**
 * Stores a single shared, workspace-scoped context document outside the
 * project tree. It is advisory data only and must always be treated as
 * untrusted project content by the consuming AI client.
 */
export class ProjectContextStore {
  private directoryPromise: Promise<string> | undefined;
  private writeTail: Promise<void> = Promise.resolve();
  private closed = false;

  public constructor(
    private readonly stateDirectory: string,
    private readonly workspaceRoot: string,
    private readonly approval: ApprovalService,
  ) {}

  public async get(): Promise<ProjectContextOutput> {
    const current = await this.readCurrent();
    return this.toOutput(current);
  }

  public async update(input: z.infer<typeof updateProjectContextInputSchema>): Promise<ProjectContextOutput> {
    this.assertOpen();
    const bytes = validateContent(input.content);
    const current = await this.readCurrent();
    const currentHash = contentHash(current.content);
    if (currentHash !== input.expectedHash) {
      throw new Error('Project context changed since it was read. Call get_project_context again and retry with its latest sha256.');
    }
    if (current.content === input.content) return this.toOutput(current);

    const nextHash = contentHash(input.content);
    const fingerprint = approvalFingerprint({
      action: 'update_project_context',
      workspaceRoot: this.workspaceRoot,
      expectedHash: input.expectedHash,
      contentHash: nextHash,
    });
    const grant = await this.approval.request({
      action: 'update_project_context',
      summary: `Update shared project context (${bytes} bytes; SHA-256 ${nextHash}).\nExact new context:\n${input.content}`,
      paths: ['(shared project context)'],
      undoable: false,
      warning: 'This shared context is provided to future AI sessions as untrusted project notes. Do not include passwords, API keys, tokens, private keys or other credentials.',
    }, fingerprint);
    grant.consume(fingerprint);
    this.assertOpen();

    return this.withWriteLock(async () => {
      this.assertOpen();
      const fresh = await this.readCurrent();
      if (contentHash(fresh.content) !== input.expectedHash) {
        throw new Error('Project context changed while approval was pending. Nothing was updated; read it again and retry.');
      }
      const next: PersistedProjectContext = {
        version: 1,
        workspaceRoot: this.workspaceRoot,
        updatedAt: new Date().toISOString(),
        content: input.content,
      };
      await this.writeAtomic(next);
      return this.toOutput(next);
    });
  }

  public close(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The LocalBridge project-context service is shutting down and cannot accept updates.');
  }

  private toOutput(value: PersistedProjectContext): ProjectContextOutput {
    return {
      content: value.content,
      sha256: contentHash(value.content),
      bytes: Buffer.byteLength(value.content, 'utf8'),
      updatedAt: value.updatedAt,
    };
  }

  private async getFilePath(): Promise<string> {
    this.directoryPromise ??= this.prepareDirectory();
    const directory = await this.directoryPromise;
    const workspaceKey = contentHash(this.workspaceRoot).slice(0, 32);
    return join(directory, `${workspaceKey}.json`);
  }

  private async prepareDirectory(): Promise<string> {
    const requested = resolve(this.stateDirectory);
    await mkdir(requested, { recursive: true, mode: 0o700 });
    const info = await lstat(requested);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('The project-context state path must be a regular directory, not a symbolic link.');
    }
    return realpath(requested);
  }

  private async readCurrent(): Promise<PersistedProjectContext> {
    const filePath = await this.getFilePath();
    let info;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if (isMissingFile(error)) return { ...emptyContext(), workspaceRoot: this.workspaceRoot };
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
      throw new Error('The saved project-context file is not a regular, singly-linked file. Refusing to read it.');
    }
    if (info.size > MAX_PERSISTED_BYTES) {
      throw new Error('The saved project-context file exceeds the allowed size and must be repaired locally.');
    }

    let raw: string;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(filePath, constants.O_RDONLY);
      const openedInfo = await handle.stat();
      if (
        !openedInfo.isFile() ||
        openedInfo.nlink > 1 ||
        openedInfo.dev !== info.dev ||
        openedInfo.ino !== info.ino ||
        openedInfo.size > MAX_PERSISTED_BYTES
      ) {
        throw new Error('The saved project-context file changed while opening it. Refusing to read it.');
      }
      raw = decodePersistedContext(await handle.readFile());
    } catch (error) {
      if (error instanceof Error && /changed while opening|NUL bytes|UTF-16/i.test(error.message)) throw error;
      throw new Error('Could not read the saved project context. Check the LocalBridge state directory permissions.');
    } finally {
      await handle?.close().catch(() => undefined);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error('The saved project context is not valid JSON. Repair or remove its state file locally.');
    }
    const record = persistedContextSchema.safeParse(parsed);
    if (!record.success || record.data.workspaceRoot !== this.workspaceRoot) {
      throw new Error('The saved project context is invalid or belongs to a different workspace.');
    }
    validateContent(record.data.content);
    return record.data;
  }

  private async writeAtomic(value: PersistedProjectContext): Promise<void> {
    const filePath = await this.getFilePath();
    // Re-check the destination before writing. rename replaces a link itself
    // rather than following it, and all temporary files are created beside it.
    try {
      const existing = await lstat(filePath);
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink > 1) {
        throw new Error('The saved project-context destination is not a regular, singly-linked file.');
      }
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }

    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_BYTES) {
      throw new Error('The serialized project context exceeds the allowed size.');
    }

    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, filePath);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private async withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.writeTail;
    this.writeTail = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
