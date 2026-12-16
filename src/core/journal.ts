import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_JOURNAL_STEPS = 50;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 20 * 1024 * 1024;

export interface JournalFileState {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly beforeBase64: string | null;
  readonly beforeMode: number | null;
  readonly afterHash: string | null;
  readonly afterExists: boolean;
}

export interface JournalStep {
  readonly id: string;
  readonly action: string;
  readonly createdAt: string;
  readonly undoable: boolean;
  readonly reason?: string;
  readonly files: readonly JournalFileState[];
}

interface JournalDocument {
  readonly version: 1;
  readonly steps: JournalStep[];
}

function hashRoot(root: string): string {
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  return createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 24);
}

function hashContent(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

export class UndoJournal {
  private readonly directory: string;
  private readonly filePath: string;
  private loaded: JournalDocument | undefined;
  private queue: Promise<void> = Promise.resolve();

  public constructor(workspaceRoot: string, stateDirectory = join(homedir(), '.localbridge', 'journal')) {
    this.directory = join(stateDirectory, hashRoot(workspaceRoot));
    this.filePath = join(this.directory, 'journal.json');
  }

  public async record(
    action: string,
    files: readonly {
      readonly path: string;
      readonly kind?: 'file' | 'directory';
      readonly before: Buffer | null;
      readonly beforeMode: number | null;
      readonly after: Buffer | null;
      readonly afterExists?: boolean;
    }[],
    forceNonUndoableReason?: string,
  ): Promise<JournalStep> {
    return this.serialized(async () => {
      const beforeBytes = files.reduce((total, file) => total + (file.before?.byteLength ?? 0), 0);
      const undoable = beforeBytes <= MAX_SNAPSHOT_BYTES && forceNonUndoableReason === undefined;
      const step: JournalStep = {
        id: randomUUID(),
        action,
        createdAt: new Date().toISOString(),
        undoable,
        ...(undoable ? {} : { reason: forceNonUndoableReason ?? `The ${beforeBytes}-byte snapshot exceeds the ${MAX_SNAPSHOT_BYTES}-byte undo limit.` }),
        files: files.map((file) => ({
          path: file.path,
          kind: file.kind ?? 'file',
          beforeBase64: undoable ? file.before?.toString('base64') ?? null : null,
          beforeMode: undoable ? file.beforeMode : null,
          afterHash: file.after === null ? null : hashContent(file.after),
          afterExists: file.afterExists ?? file.after !== null,
        })),
      };

      if (Buffer.byteLength(JSON.stringify(step)) > MAX_JOURNAL_BYTES) {
        throw new Error('This operation creates an undo journal entry that exceeds the journal size limit. No journal state was changed.');
      }

      const document = await this.load();
      document.steps.push(step);
      while (document.steps.length > MAX_JOURNAL_STEPS || Buffer.byteLength(JSON.stringify(document)) > MAX_JOURNAL_BYTES) {
        document.steps.shift();
      }
      await this.save(document);
      return step;
    });
  }

  public async latest(): Promise<JournalStep | null> {
    return this.serialized(async () => {
      const document = await this.load();
      return document.steps.at(-1) ?? null;
    });
  }

  public async removeLatest(expectedId: string): Promise<void> {
    await this.serialized(async () => {
      const document = await this.load();
      const latest = document.steps.at(-1);
      if (!latest || latest.id !== expectedId) {
        throw new Error('The undo journal changed while the operation was being approved. Retry the undo operation.');
      }
      document.steps.pop();
      await this.save(document);
    });
  }

  private async serialized<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async load(): Promise<JournalDocument> {
    if (this.loaded) {
      return this.loaded;
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (
        typeof parsed === 'object' && parsed !== null &&
        'version' in parsed && parsed.version === 1 &&
        'steps' in parsed && Array.isArray(parsed.steps)
      ) {
        this.loaded = parsed as JournalDocument;
      } else {
        throw new Error('Unsupported undo journal format.');
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        this.loaded = { version: 1, steps: [] };
      } else {
        throw new Error('The LocalBridge undo journal could not be read safely. It was not modified.', { cause: error });
      }
    }
    return this.loaded;
  }

  private async save(document: JournalDocument): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await chmod(this.directory, 0o700);
    }
    const temporaryPath = join(this.directory, `.journal-${randomUUID()}.tmp`);
    const payload = JSON.stringify(document);
    await writeFile(temporaryPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      await chmod(temporaryPath, 0o600);
    }
    await rename(temporaryPath, this.filePath);
    this.loaded = document;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}