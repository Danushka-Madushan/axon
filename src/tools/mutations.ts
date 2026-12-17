import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalService,
  approvalFingerprint,
} from '../core/approval.js';
import { UndoJournal, type JournalFileState, type JournalStep } from '../core/journal.js';
import { getWorkspaceRelativePath, resolveWorkspacePath, type Workspace } from '../core/workspace.js';

const MAX_MUTATION_BYTES = 5 * 1024 * 1024;
const MAX_TREE_OPERATION_BYTES = 50 * 1024 * 1024;
const MAX_TREE_ENTRIES = 5_000;
const MAX_PATCH_FILES = 50;
const locks = new Map<string, Promise<void>>();

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/i, 'expectedHash must be a SHA-256 hex digest');

export const writeFileInputSchema = z.object({
  path: z.string().trim().min(1),
  content: z.string().max(MAX_MUTATION_BYTES),
  expectedHash: hashSchema,
});

export const applyPatchInputSchema = z.object({
  patch: z.string().min(1).max(MAX_MUTATION_BYTES),
  expectedHashes: z.record(z.string(), hashSchema).default({}),
});

export const applyPatchOutputSchema = z.object({
  action: z.literal('apply_patch'),
  changedFiles: z.array(z.string()),
  bytesWritten: z.number().int().nonnegative(),
  undoable: z.boolean(),
  journalId: z.string(),
});

export const editFileInputSchema = z.object({
  path: z.string().trim().min(1),
  oldString: z.string().min(1).max(MAX_MUTATION_BYTES),
  newString: z.string().max(MAX_MUTATION_BYTES),
  expectedHash: hashSchema,
});

export const createFileInputSchema = z.object({
  path: z.string().trim().min(1),
  content: z.string().max(MAX_MUTATION_BYTES),
});

export const createDirectoryInputSchema = z.object({
  path: z.string().trim().min(1),
});

export const deleteFileInputSchema = z.object({
  path: z.string().trim().min(1),
});

export const deleteDirectoryInputSchema = z.object({
  path: z.string().trim().min(1),
  recursive: z.boolean().default(false),
});

export const movePathInputSchema = z.object({
  source: z.string().trim().min(1),
  destination: z.string().trim().min(1),
});

export const mutationOutputSchema = z.object({
  path: z.string(),
  action: z.string(),
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  undoable: z.boolean(),
  journalId: z.string(),
});

export interface MutationContext {
  readonly workspace: Workspace;
  readonly approval: ApprovalService;
  readonly journal: UndoJournal;
}

async function withWorkspaceMutationLock<T>(workspace: Workspace, action: () => Promise<T>): Promise<T> {
  // A workspace-wide lock also serializes parent/child operations such as
  // creating a file while a containing directory is being moved or removed.
  return withPathLock(workspace.root, action);
}

function assertTextContent(text: string): void {
  if (text.includes('\0')) {
    throw new Error('NUL characters are not accepted in workspace text files.');
  }
}

async function withPathLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = locks.get(path) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolvePromise) => { release = resolvePromise; });
  locks.set(path, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (locks.get(path) === current) {
      locks.delete(path);
    }
  }
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function decodeUtf8(buffer: Buffer): string {
  if (buffer.includes(0)) {
    throw new Error('The target is binary; LocalBridge only mutates UTF-8 text files.');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('The target is not valid UTF-8. Non-UTF-8 files are not re-encoded.');
  }
}

function preserveTextFormat(original: Buffer, replacement: string): string {
  const oldText = decodeUtf8(original);
  const hadBom = original.length >= 3 && original[0] === 0xef && original[1] === 0xbb && original[2] === 0xbf;
  const newline = oldText.includes('\r\n') ? '\r\n' : oldText.includes('\r') ? '\r' : '\n';
  let output = replacement.replace(/\r\n|\r|\n/g, newline);
  if (hadBom && !output.startsWith('\uFEFF')) {
    output = `\uFEFF${output}`;
  }
  const originalHasFinalNewline = /(?:\r\n|\r|\n)$/.test(oldText);
  const replacementHasFinalNewline = /(?:\r\n|\r|\n)$/.test(output);
  if (originalHasFinalNewline && !replacementHasFinalNewline) {
    output += newline;
  } else if (!originalHasFinalNewline && replacementHasFinalNewline) {
    output = output.slice(0, -newline.length);
  }
  return output;
}

async function atomicReplace(path: string, content: Buffer, mode: number): Promise<void> {
  const temporaryPath = join(dirname(path), `.localbridge-${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, content, { flag: 'wx', mode });
    if (process.platform !== 'win32') {
      await chmod(temporaryPath, mode & 0o777);
    }
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function atomicCreate(path: string, content: Buffer, mode = 0o600): Promise<void> {
  const temporaryPath = join(dirname(path), `.localbridge-${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, content, { flag: 'wx', mode });
    if (process.platform !== 'win32') {
      await chmod(temporaryPath, mode & 0o777);
    }
    await link(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    if (isNodeError(error) && error.code === 'EEXIST') {
      throw new Error('The target already exists. Use write_file with its current SHA-256 hash to overwrite it.');
    }
    throw error;
  }
  try {
    await unlink(temporaryPath);
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

async function readExistingFile(path: string): Promise<{ content: Buffer; mode: number }> {
  const info = await lstat(path);
  if (!info.isFile()) {
    throw new Error('The target must be a regular file.');
  }
  if (info.size > MAX_MUTATION_BYTES) {
    throw new Error(`The target exceeds the ${MAX_MUTATION_BYTES}-byte mutation limit.`);
  }
  const content = await readFile(path);
  decodeUtf8(content);
  return { content, mode: info.mode };
}

async function approveMutation(
  context: MutationContext,
  action: string,
  path: string,
  fingerprint: string,
  summary: string,
  undoable: boolean,
) {
  return context.approval.request({
    action,
    summary,
    paths: [path],
    undoable,
    ...(undoable ? {} : { warning: 'This change will not have a restorable content snapshot.' }),
  }, fingerprint);
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  return text.split(/\r\n|\r|\n/).length - (/(?:\r\n|\r|\n)$/.test(text) ? 1 : 0);
}

export async function writeWorkspaceFile(context: MutationContext, input: z.infer<typeof writeFileInputSchema>) {
  const initialPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write', mustExist: true });
  return withWorkspaceMutationLock(context.workspace, async () => {
    const before = await readExistingFile(initialPath);
    const actualHash = sha256(before.content);
    if (actualHash !== input.expectedHash.toLowerCase()) {
      throw new Error(`Stale write rejected. Expected SHA-256 ${input.expectedHash}, but the current file hash is ${actualHash}. Read the file again before retrying.`);
    }

    const nextText = preserveTextFormat(before.content, input.content);
    assertTextContent(nextText);
    const nextBuffer = Buffer.from(nextText, 'utf8');
    if (nextBuffer.byteLength > MAX_MUTATION_BYTES) throw new Error(`New content exceeds the ${MAX_MUTATION_BYTES}-byte mutation limit.`);
    const fingerprint = approvalFingerprint({ action: 'write_file', path: input.path, expectedHash: input.expectedHash, contentHash: sha256(nextBuffer) });
    const grant = await approveMutation(context, 'write_file', input.path, fingerprint, `Overwrite existing file (${nextBuffer.byteLength} bytes).`, before.content.byteLength <= MAX_MUTATION_BYTES);

    const checkedPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write', mustExist: true });
    if (checkedPath !== initialPath) throw new Error('The target path changed while approval was pending.');
    const current = await readExistingFile(checkedPath);
    if (sha256(current.content) !== actualHash) throw new Error('The target changed while approval was pending. Read it again and retry.');
    grant.consume(fingerprint);

    await atomicReplace(checkedPath, nextBuffer, before.mode);
    let journalStep;
    try {
      journalStep = await context.journal.record('write_file', [{
        path: input.path,
        before: before.content,
        beforeMode: before.mode,
        after: nextBuffer,
      }]);
    } catch (error) {
      await atomicReplace(checkedPath, before.content, before.mode);
      throw new Error('The undo journal could not be updated. The file change was rolled back.', { cause: error });
    }

    return {
      path: input.path,
      action: 'write_file',
      bytes: nextBuffer.byteLength,
      lines: lineCount(nextText),
      sha256: sha256(nextBuffer),
      undoable: journalStep.undoable,
      journalId: journalStep.id,
    };
  });
}

export async function editWorkspaceFile(context: MutationContext, input: z.infer<typeof editFileInputSchema>) {
  const initialPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write', mustExist: true });
  return withWorkspaceMutationLock(context.workspace, async () => {
    const before = await readExistingFile(initialPath);
    const actualHash = sha256(before.content);
    if (actualHash !== input.expectedHash.toLowerCase()) {
      throw new Error(`Stale edit rejected. Expected SHA-256 ${input.expectedHash}, but the current file hash is ${actualHash}. Read the file again before retrying.`);
    }

    const originalText = decodeUtf8(before.content);
    const newline = originalText.includes('\r\n') ? '\r\n' : originalText.includes('\r') ? '\r' : '\n';
    const oldString = input.oldString.replace(/\r\n|\r|\n/g, newline);
    const newString = input.newString.replace(/\r\n|\r|\n/g, newline);
    const firstIndex = originalText.indexOf(oldString);
    if (firstIndex < 0) throw new Error('The exact oldString was not found. Read the file and retry with matching context.');
    if (originalText.indexOf(oldString, firstIndex + oldString.length) >= 0) {
      throw new Error('The exact oldString is ambiguous because it appears more than once. Include more surrounding context.');
    }

    const replacement = preserveTextFormat(before.content, originalText.slice(0, firstIndex) + newString + originalText.slice(firstIndex + oldString.length));
    assertTextContent(replacement);
    const nextBuffer = Buffer.from(replacement, 'utf8');
    if (nextBuffer.byteLength > MAX_MUTATION_BYTES) throw new Error(`Edited content exceeds the ${MAX_MUTATION_BYTES}-byte mutation limit.`);
    const fingerprint = approvalFingerprint({ action: 'edit_file', path: input.path, expectedHash: input.expectedHash, oldStringHash: sha256(Buffer.from(oldString)), newStringHash: sha256(Buffer.from(newString)) });
    const grant = await approveMutation(context, 'edit_file', input.path, fingerprint, 'Replace one exact, unique text block in an existing file.', true);

    const checkedPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write', mustExist: true });
    const current = await readExistingFile(checkedPath);
    if (checkedPath !== initialPath || sha256(current.content) !== actualHash) throw new Error('The target changed while approval was pending. Read it again and retry.');
    grant.consume(fingerprint);

    await atomicReplace(checkedPath, nextBuffer, before.mode);
    let journalStep;
    try {
      journalStep = await context.journal.record('edit_file', [{ path: input.path, before: before.content, beforeMode: before.mode, after: nextBuffer }]);
    } catch (error) {
      await atomicReplace(checkedPath, before.content, before.mode);
      throw new Error('The undo journal could not be updated. The edit was rolled back.', { cause: error });
    }

    return {
      path: input.path,
      action: 'edit_file',
      bytes: nextBuffer.byteLength,
      lines: lineCount(replacement),
      sha256: sha256(nextBuffer),
      undoable: journalStep.undoable,
      journalId: journalStep.id,
    };
  });
}

export async function createWorkspaceFile(context: MutationContext, input: z.infer<typeof createFileInputSchema>) {
  const targetPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write' });
  return withWorkspaceMutationLock(context.workspace, async () => {
    try {
      await lstat(targetPath);
      throw new Error('The target already exists. Use write_file with its current SHA-256 hash to overwrite it.');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    const parentInfo = await lstat(dirname(targetPath));
    if (!parentInfo.isDirectory()) throw new Error('The parent directory does not exist. Create it first.');

    assertTextContent(input.content);
    const content = Buffer.from(input.content, 'utf8');
    if (content.byteLength > MAX_MUTATION_BYTES) throw new Error(`New file exceeds the ${MAX_MUTATION_BYTES}-byte creation limit.`);
    const fingerprint = approvalFingerprint({ action: 'create_file', path: input.path, contentHash: sha256(content) });
    const grant = await approveMutation(context, 'create_file', input.path, fingerprint, `Create a new file (${content.byteLength} bytes).`, true);
    const rechecked = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write' });
    if (rechecked !== targetPath) throw new Error('The target path changed while approval was pending.');
    try {
      await lstat(rechecked);
      throw new Error('The target was created while approval was pending. No file was overwritten.');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    grant.consume(fingerprint);
    await atomicCreate(rechecked, content);

    let journalStep;
    try {
      journalStep = await context.journal.record('create_file', [{ path: input.path, before: null, beforeMode: null, after: content }]);
    } catch (error) {
      await unlink(rechecked).catch(() => undefined);
      throw new Error('The undo journal could not be updated. The new file was removed.', { cause: error });
    }

    return {
      path: input.path,
      action: 'create_file',
      bytes: content.byteLength,
      lines: lineCount(input.content),
      sha256: sha256(content),
      undoable: journalStep.undoable,
      journalId: journalStep.id,
    };
  });
}

export async function createWorkspaceDirectory(context: MutationContext, input: z.infer<typeof createDirectoryInputSchema>) {
  const targetPath = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write' });
  return withWorkspaceMutationLock(context.workspace, async () => {
    try {
      await lstat(targetPath);
      throw new Error('The directory target already exists.');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    const parentInfo = await lstat(dirname(targetPath));
    if (!parentInfo.isDirectory()) throw new Error('The parent directory does not exist. Create parent directories first.');

    const fingerprint = approvalFingerprint({ action: 'create_directory', path: input.path });
    const grant = await approveMutation(context, 'create_directory', input.path, fingerprint, 'Create one empty directory.', true);
    const rechecked = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write' });
    if (rechecked !== targetPath) throw new Error('The directory path changed while approval was pending.');
    grant.consume(fingerprint);
    await mkdir(rechecked);
    let journalStep;
    try {
      journalStep = await context.journal.record('create_directory', [{
        path: input.path,
        kind: 'directory',
        before: null,
        beforeMode: null,
        after: null,
        afterExists: true,
      }]);
    } catch (error) {
      await rm(rechecked, { recursive: false }).catch(() => undefined);
      throw new Error('The undo journal could not be updated. The new directory was removed.', { cause: error });
    }

    return {
      path: input.path,
      action: 'create_directory',
      bytes: 0,
      lines: 0,
      sha256: null,
      undoable: journalStep.undoable,
      journalId: journalStep.id,
    };
  });
}

interface TreeEntry {
  readonly path: string;
  readonly absolutePath: string;
  readonly kind: 'file' | 'directory';
  readonly before: Buffer | null;
  readonly mode: number;
  readonly size: number;
}

interface TreeSnapshot {
  readonly entries: TreeEntry[];
  readonly totalBytes: number;
  readonly undoable: boolean;
  readonly fingerprint: string;
}

async function collectPathTree(workspace: Workspace, inputPath: string): Promise<TreeSnapshot> {
  const rootPath = await resolveWorkspacePath(workspace, inputPath, {
    operation: 'write',
    mustExist: true,
  });
  const rootRelative = getWorkspaceRelativePath(workspace, rootPath).split(sep).join('/');
  const entries: TreeEntry[] = [];
  let totalBytes = 0;

  async function visit(path: string, relativePath: string): Promise<void> {
    if (entries.length >= MAX_TREE_ENTRIES) {
      throw new Error(`The target tree exceeds the ${MAX_TREE_ENTRIES}-entry safety limit. Split the operation into smaller parts.`);
    }
    const canonicalPath = await resolveWorkspacePath(workspace, relativePath, {
      operation: 'write',
      mustExist: true,
    });
    const info = await lstat(canonicalPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Cannot move or delete ${relativePath}: symbolic links inside a target tree are not allowed.`);
    }

    if (info.isDirectory()) {
      entries.push({ path: relativePath, absolutePath: canonicalPath, kind: 'directory', before: null, mode: info.mode, size: 0 });
      const children = await readdir(canonicalPath);
      children.sort((left, right) => left.localeCompare(right, 'en', { sensitivity: 'base' }) || left.localeCompare(right, 'en'));
      for (const child of children) {
        const childRelative = `${relativePath}/${child}`;
        await visit(join(canonicalPath, child), childRelative);
      }
      return;
    }

    if (!info.isFile()) {
      throw new Error(`Cannot move or delete ${relativePath}: only regular files and directories are supported.`);
    }
    if (info.size > MAX_TREE_OPERATION_BYTES || totalBytes + info.size > MAX_TREE_OPERATION_BYTES) {
      throw new Error(`The target tree exceeds the ${MAX_TREE_OPERATION_BYTES}-byte safety limit. Split the operation into smaller parts.`);
    }

    const content = await readFile(canonicalPath);
    totalBytes += content.byteLength;
    entries.push({ path: relativePath, absolutePath: canonicalPath, kind: 'file', before: content, mode: info.mode, size: content.byteLength });
  }

  await visit(rootPath, rootRelative);
  const fingerprint = approvalFingerprint(entries.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    mode: entry.mode,
    size: entry.size,
    hash: entry.before ? sha256(entry.before) : null,
  })));
  return {
    entries,
    totalBytes,
    undoable: totalBytes <= MAX_MUTATION_BYTES,
    fingerprint,
  };
}

function snapshotForJournal(snapshot: TreeSnapshot, afterExists: boolean) {
  return snapshot.entries.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    before: entry.before,
    beforeMode: entry.mode,
    after: afterExists && entry.kind === 'file' ? entry.before : null,
    afterExists,
  }));
}

function mappedSnapshotForJournal(
  snapshot: TreeSnapshot,
  sourceRoot: string,
  destinationRoot: string,
) {
  return snapshot.entries.map((entry) => {
    const suffix = relative(sourceRoot, entry.absolutePath).split(sep).join('/');
    const destination = suffix ? `${destinationRoot}/${suffix}` : destinationRoot;
    return {
      path: destination,
      kind: entry.kind,
      before: null,
      beforeMode: null,
      after: entry.before,
      afterExists: true,
    };
  });
}

export async function deleteWorkspaceFile(context: MutationContext, input: z.infer<typeof deleteFileInputSchema>) {
  return withWorkspaceMutationLock(context.workspace, async () => {
    const absolutePath = await resolveWorkspacePath(context.workspace, input.path, {
      operation: 'write',
      mustExist: true,
    });
    const info = await lstat(absolutePath);
    if (!info.isFile()) throw new Error('delete_file only accepts a regular file. Use delete_directory for directories.');
    if (info.size > MAX_TREE_OPERATION_BYTES) throw new Error(`The file exceeds the ${MAX_TREE_OPERATION_BYTES}-byte deletion safety limit.`);
    const before = await readFile(absolutePath);
    const beforeHash = sha256(before);
    const fingerprint = approvalFingerprint({ action: 'delete_file', path: input.path, beforeHash });
    const grant = await approveMutation(context, 'delete_file', input.path, fingerprint, `Permanently remove one file (${info.size} bytes) from the workspace.`, before.byteLength <= MAX_MUTATION_BYTES);

    const rechecked = await resolveWorkspacePath(context.workspace, input.path, { operation: 'write', mustExist: true });
    const currentInfo = await lstat(rechecked);
    const current = await readFile(rechecked);
    if (rechecked !== absolutePath || !currentInfo.isFile() || sha256(current) !== beforeHash) {
      throw new Error('The file changed while approval was pending. Nothing was deleted; inspect it and retry.');
    }
    grant.consume(fingerprint);
    await unlink(rechecked);

    let step: JournalStep;
    try {
      step = await context.journal.record('delete_file', [{
        path: input.path,
        before,
        beforeMode: info.mode,
        after: null,
        afterExists: false,
      }]);
    } catch (error) {
      await atomicCreate(rechecked, before, info.mode);
      throw new Error('The undo journal could not be updated. The deleted file was restored.', { cause: error });
    }

    return {
      path: input.path,
      action: 'delete_file',
      bytes: before.byteLength,
      lines: 0,
      sha256: beforeHash,
      undoable: step.undoable,
      journalId: step.id,
    };
  });
}

export async function deleteWorkspaceDirectory(context: MutationContext, input: z.infer<typeof deleteDirectoryInputSchema>) {
  return withWorkspaceMutationLock(context.workspace, async () => {
    const absolutePath = await resolveWorkspacePath(context.workspace, input.path, {
      operation: 'write',
      mustExist: true,
    });
    if (absolutePath === context.workspace.root) {
      throw new Error('The workspace root cannot be deleted. Select a child directory instead.');
    }

    const snapshot = await collectPathTree(context.workspace, input.path);
    if (snapshot.entries[0]?.kind !== 'directory') throw new Error('delete_directory only accepts a directory. Use delete_file for files.');
    if (snapshot.entries.length > 1 && !input.recursive) {
      throw new Error('The directory is not empty. Set recursive=true to request deletion of its contents.');
    }

    const fingerprint = approvalFingerprint({ action: 'delete_directory', path: input.path, recursive: input.recursive, tree: snapshot.fingerprint });
    const grant = await context.approval.request({
      action: 'delete_directory',
      summary: `Delete directory tree containing ${snapshot.entries.length - 1} descendants and ${snapshot.totalBytes} file bytes.`,
      paths: snapshot.entries.map((entry) => entry.path),
      undoable: snapshot.undoable,
      ...(!snapshot.undoable ? { warning: `The ${snapshot.totalBytes}-byte tree exceeds the undo snapshot limit.` } : {}),
    }, fingerprint);

    const freshSnapshot = await collectPathTree(context.workspace, input.path);
    if (freshSnapshot.fingerprint !== snapshot.fingerprint) {
      throw new Error('The directory tree changed while approval was pending. Nothing was deleted; inspect it and retry.');
    }
    grant.consume(fingerprint);
    await rm(absolutePath, { recursive: true, force: false });

    let step: JournalStep;
    try {
      step = await context.journal.record('delete_directory', snapshotForJournal(snapshot, false),
        snapshot.undoable ? undefined : `The ${snapshot.totalBytes}-byte tree exceeds the ${MAX_MUTATION_BYTES}-byte undo snapshot limit.`);
    } catch (error) {
      await restoreTreeSnapshot(absolutePath, snapshot.entries);
      throw new Error('The undo journal could not be updated. The deleted directory was restored.', { cause: error });
    }

    return {
      path: input.path,
      action: 'delete_directory',
      bytes: snapshot.totalBytes,
      lines: 0,
      sha256: null,
      undoable: step.undoable,
      journalId: step.id,
    };
  });
}

async function restoreTreeSnapshot(rootAbsolute: string, entries: readonly TreeEntry[]): Promise<void> {
  for (const entry of entries.filter((item) => item.kind === 'directory').sort((a, b) => a.path.length - b.path.length)) {
    await mkdir(entry.absolutePath, { recursive: true, mode: entry.mode & 0o777 }).catch((error) => {
      if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
    });
  }
  for (const entry of entries.filter((item) => item.kind === 'file')) {
    if (entry.before === null) throw new Error('A required file snapshot is unavailable.');
    await atomicCreate(entry.absolutePath, entry.before, entry.mode);
  }
  if (entries.length === 0) {
    await mkdir(rootAbsolute, { recursive: false });
  }
}

export async function moveWorkspacePath(context: MutationContext, input: z.infer<typeof movePathInputSchema>) {
  return withWorkspaceMutationLock(context.workspace, async () => {
    const sourceAbsolute = await resolveWorkspacePath(context.workspace, input.source, { operation: 'write', mustExist: true });
    const destinationAbsolute = await resolveWorkspacePath(context.workspace, input.destination, { operation: 'write' });
    if (sourceAbsolute === destinationAbsolute) throw new Error('Source and destination are the same path.');
    const destinationRelative = getWorkspaceRelativePath(context.workspace, destinationAbsolute);
    const sourceRelative = getWorkspaceRelativePath(context.workspace, sourceAbsolute);
    if (sourceAbsolute === context.workspace.root) {
      throw new Error('The workspace root cannot be moved. Select a child path instead.');
    }
    if (destinationRelative.startsWith(`${sourceRelative}${sep}`)) {
      throw new Error('A directory cannot be moved into itself or one of its descendants.');
    }

    try {
      await lstat(destinationAbsolute);
      throw new Error('The destination already exists. LocalBridge never silently overwrites move destinations.');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    const parentInfo = await lstat(dirname(destinationAbsolute));
    if (!parentInfo.isDirectory()) throw new Error('The destination parent directory does not exist.');

    const snapshot = await collectPathTree(context.workspace, input.source);
    const fingerprint = approvalFingerprint({
      action: 'move_path',
      source: input.source,
      destination: input.destination,
      tree: snapshot.fingerprint,
    });
    const grant = await context.approval.request({
      action: 'move_path',
      summary: `Move ${snapshot.entries[0]?.kind ?? 'path'} with ${snapshot.entries.length - 1} descendants to ${input.destination}.`,
      paths: [input.source, input.destination],
      undoable: snapshot.undoable,
      ...(!snapshot.undoable ? { warning: `The ${snapshot.totalBytes}-byte tree exceeds the undo snapshot limit.` } : {}),
    }, fingerprint);

    const freshSnapshot = await collectPathTree(context.workspace, input.source);
    if (freshSnapshot.fingerprint !== snapshot.fingerprint) throw new Error('The source changed while approval was pending. Nothing was moved.');
    const checkedDestination = await resolveWorkspacePath(context.workspace, input.destination, { operation: 'write' });
    if (checkedDestination !== destinationAbsolute) throw new Error('The destination path changed while approval was pending.');
    try {
      await lstat(checkedDestination);
      throw new Error('The destination was created while approval was pending. No path was overwritten.');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    grant.consume(fingerprint);
    await rename(sourceAbsolute, destinationAbsolute);

    const sourceJournal = snapshot.entries.map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      before: entry.before,
      beforeMode: entry.mode,
      after: null,
      afterExists: false,
    }));
    const destinationJournal = mappedSnapshotForJournal(snapshot, sourceAbsolute, destinationRelative.split(sep).join('/'));
    let step: JournalStep;
    try {
      step = await context.journal.record('move_path', [...sourceJournal, ...destinationJournal],
        snapshot.undoable ? undefined : `The ${snapshot.totalBytes}-byte tree exceeds the ${MAX_MUTATION_BYTES}-byte undo snapshot limit.`);
    } catch (error) {
      await rename(destinationAbsolute, sourceAbsolute);
      throw new Error('The undo journal could not be updated. The move was rolled back.', { cause: error });
    }

    return {
      path: input.destination,
      action: 'move_path',
      bytes: snapshot.totalBytes,
      lines: 0,
      sha256: null,
      undoable: step.undoable,
      journalId: step.id,
    };
  });
}

interface CurrentPathState {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly exists: boolean;
  readonly content: Buffer | null;
  readonly mode: number | null;
}

async function readCurrentPathState(workspace: Workspace, path: string, kind: 'file' | 'directory'): Promise<CurrentPathState> {
  const absolutePath = await resolveWorkspacePath(workspace, path, { operation: 'write' });
  try {
    const info = await lstat(absolutePath);
    if (kind === 'directory') {
      if (!info.isDirectory()) throw new Error(`Undo conflict: ${path} is no longer a directory.`);
      return { path, kind, exists: true, content: null, mode: info.mode };
    }
    if (!info.isFile()) throw new Error(`Undo conflict: ${path} is no longer a regular file.`);
    const content = await readFile(absolutePath);
    return { path, kind, exists: true, content, mode: info.mode };
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { path, kind, exists: false, content: null, mode: null };
    }
    throw error;
  }
}

function stateFromJournalBefore(entry: JournalFileState): CurrentPathState {
  const exists = entry.beforeMode !== null || entry.beforeBase64 !== null;
  return {
    path: entry.path,
    kind: entry.kind,
    exists,
    content: entry.beforeBase64 === null ? null : Buffer.from(entry.beforeBase64, 'base64'),
    mode: entry.beforeMode,
  };
}

async function captureAndValidateJournalAfter(workspace: Workspace, step: JournalStep): Promise<CurrentPathState[]> {
  const states: CurrentPathState[] = [];
  for (const entry of step.files) {
    const state = await readCurrentPathState(workspace, entry.path, entry.kind);
    if (state.exists !== entry.afterExists) {
      throw new Error(`Undo conflict: ${entry.path} no longer has the state recorded by the last LocalBridge operation.`);
    }
    if (entry.kind === 'file' && state.exists && state.content && sha256(state.content) !== entry.afterHash) {
      throw new Error(`Undo conflict: ${entry.path} has changed since the last LocalBridge operation. It was not modified.`);
    }
    if (entry.kind === 'directory' && state.exists) {
      const absolutePath = await resolveWorkspacePath(workspace, entry.path, { operation: 'write', mustExist: true });
      const children = await readdir(absolutePath);
      const trackedChildren = step.files.filter((item) => item.path.startsWith(`${entry.path.replaceAll('\\', '/')}/`));
      if (trackedChildren.length === 0 && children.length > 0) {
        throw new Error(`Undo conflict: ${entry.path} is no longer empty.`);
      }
    }
    states.push(state);
  }
  return states;
}

async function applyPathStates(workspace: Workspace, states: readonly CurrentPathState[]): Promise<void> {
  const orderedForRemoval = [...states].filter((state) => !state.exists).sort((a, b) => b.path.length - a.path.length);
  for (const state of orderedForRemoval) {
    const absolutePath = await resolveWorkspacePath(workspace, state.path, { operation: 'write' });
    try {
      if (state.kind === 'directory') await rmdir(absolutePath);
      else await unlink(absolutePath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
  }

  const directories = [...states].filter((state) => state.exists && state.kind === 'directory').sort((a, b) => a.path.length - b.path.length);
  for (const state of directories) {
    const absolutePath = await resolveWorkspacePath(workspace, state.path, { operation: 'write' });
    try {
      const info = await lstat(absolutePath);
      if (!info.isDirectory()) throw new Error(`Cannot restore directory ${state.path}: a non-directory item occupies the path.`);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        await mkdir(absolutePath, { mode: (state.mode ?? 0o700) & 0o777 });
      } else {
        throw error;
      }
    }
  }

  const files = [...states].filter((state) => state.exists && state.kind === 'file').sort((a, b) => a.path.length - b.path.length);
  for (const state of files) {
    if (state.content === null) throw new Error(`The undo snapshot for ${state.path} is missing.`);
    const absolutePath = await resolveWorkspacePath(workspace, state.path, { operation: 'write' });
    let exists = false;
    try {
      const info = await lstat(absolutePath);
      if (!info.isFile()) throw new Error(`Cannot restore ${state.path}: a non-file item occupies the path.`);
      exists = true;
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    if (exists) await atomicReplace(absolutePath, state.content, state.mode ?? 0o600);
    else await atomicCreate(absolutePath, state.content, state.mode ?? 0o600);
  }
}

export async function undoWorkspaceEdit(context: MutationContext) {
  return withWorkspaceMutationLock(context.workspace, async () => {
    const step = await context.journal.latest();
    if (!step) throw new Error('There are no LocalBridge file changes available to undo.');
    if (!step.undoable) {
      throw new Error(`The latest operation (${step.action}) cannot be undone. ${step.reason ?? 'Its snapshot is unavailable.'}`);
    }

    const currentStates = await captureAndValidateJournalAfter(context.workspace, step);
    const beforeStates = step.files.map(stateFromJournalBefore);
    const fingerprint = approvalFingerprint({ action: 'undo_edit', journalId: step.id, paths: step.files.map((entry) => entry.path) });
    const grant = await context.approval.request({
      action: 'undo_edit',
      summary: `Undo the most recent LocalBridge operation: ${step.action}.`,
      paths: step.files.map((entry) => entry.path),
      undoable: true,
    }, fingerprint);

    const freshStates = await captureAndValidateJournalAfter(context.workspace, step);
    const freshFingerprint = approvalFingerprint(freshStates.map((state) => ({
      path: state.path,
      kind: state.kind,
      exists: state.exists,
      hash: state.content ? sha256(state.content) : null,
    })));
    const initialFingerprint = approvalFingerprint(currentStates.map((state) => ({
      path: state.path,
      kind: state.kind,
      exists: state.exists,
      hash: state.content ? sha256(state.content) : null,
    })));
    if (freshFingerprint !== initialFingerprint) throw new Error('The affected paths changed while approval was pending. Undo was cancelled.');
    grant.consume(fingerprint);

    try {
      await applyPathStates(context.workspace, beforeStates);
      await context.journal.removeLatest(step.id);
    } catch (error) {
      await applyPathStates(context.workspace, currentStates).catch((rollbackError: unknown) => {
        throw new Error('Undo failed and automatic rollback also failed. Inspect the affected paths immediately.', { cause: rollbackError });
      });
      throw new Error('Undo could not be completed. The files were restored to their pre-undo state.', { cause: error });
    }

    return {
      path: step.files.map((entry) => entry.path).join(', '),
      action: 'undo_edit',
      bytes: currentStates.reduce((total, state) => total + (state.content?.byteLength ?? 0), 0),
      lines: 0,
      sha256: null,
      undoable: true,
      journalId: step.id,
    };
  });
}

type ParsedPatchChange =
  | { readonly type: 'add'; readonly path: string; readonly content: string }
  | { readonly type: 'delete'; readonly path: string }
  | { readonly type: 'update'; readonly path: string; readonly destination?: string; readonly hunks: readonly { oldLines: string[]; newLines: string[] }[] };

function parseApplyPatch(patch: string): ParsedPatchChange[] {
  const lines = patch.replace(/\r\n|\r/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') {
    throw new Error('Patch must start with *** Begin Patch and end with *** End Patch.');
  }

  const changes: ParsedPatchChange[] = [];
  let index = 1;
  while (index < lines.length - 1) {
    const header = lines[index] ?? '';
    const addMatch = /^\*\*\* Add File: (.+)$/.exec(header);
    const deleteMatch = /^\*\*\* Delete File: (.+)$/.exec(header);
    const updateMatch = /^\*\*\* Update File: (.+)$/.exec(header);
    if (addMatch) {
      const path = addMatch[1]?.trim();
      if (!path) throw new Error('Add File requires a workspace-relative path.');
      index += 1;
      const addedLines: string[] = [];
      while (index < lines.length - 1 && !lines[index]?.startsWith('*** ')) {
        const line = lines[index] ?? '';
        if (!line.startsWith('+')) throw new Error(`Add File ${path}: every content line must start with '+'.`);
        addedLines.push(line.slice(1));
        index += 1;
      }
      const content = addedLines.length > 0 ? `${addedLines.join('\n')}\n` : '';
      assertTextContent(content);
      changes.push({ type: 'add', path, content });
      continue;
    }

    if (deleteMatch) {
      const path = deleteMatch[1]?.trim();
      if (!path) throw new Error('Delete File requires a workspace-relative path.');
      changes.push({ type: 'delete', path });
      index += 1;
      continue;
    }

    if (updateMatch) {
      const path = updateMatch[1]?.trim();
      if (!path) throw new Error('Update File requires a workspace-relative path.');
      index += 1;
      let destination: string | undefined;
      if (lines[index]?.startsWith('*** Move to: ')) {
        destination = lines[index]?.slice('*** Move to: '.length).trim();
        if (!destination) throw new Error(`Update File ${path}: Move to requires a destination path.`);
        index += 1;
      }

      const hunks: Array<{ oldLines: string[]; newLines: string[] }> = [];
      while (index < lines.length - 1 && lines[index]?.startsWith('@@')) {
        index += 1;
        const oldLines: string[] = [];
        const newLines: string[] = [];
        let changed = false;
        while (index < lines.length - 1) {
          const line = lines[index] ?? '';
          if (line.startsWith('@@') || line.startsWith('*** ')) break;
          index += 1;
          if (line.startsWith('\\ No newline at end of file')) continue;
          if (line.startsWith(' ')) {
            oldLines.push(line.slice(1));
            newLines.push(line.slice(1));
          } else if (line.startsWith('-')) {
            oldLines.push(line.slice(1));
            changed = true;
          } else if (line.startsWith('+')) {
            newLines.push(line.slice(1));
            changed = true;
          } else {
            throw new Error(`Update File ${path}: invalid hunk line. Each line must begin with space, '+' or '-'.`);
          }
        }
        if (!changed || oldLines.length === 0) {
          throw new Error(`Update File ${path}: each hunk must contain a change and enough old context to locate it uniquely.`);
        }
        hunks.push({ oldLines, newLines });
      }
      if (hunks.length === 0) throw new Error(`Update File ${path}: at least one @@ hunk is required.`);
      changes.push({ type: 'update', path, ...(destination ? { destination } : {}), hunks });
      continue;
    }

    throw new Error(`Unsupported patch instruction: ${header}`);
  }

  if (changes.length === 0) throw new Error('Patch does not contain any file changes.');
  if (changes.length > MAX_PATCH_FILES) throw new Error(`A single patch is limited to ${MAX_PATCH_FILES} file operations.`);
  return changes;
}

interface PreparedPatchChange {
  readonly type: ParsedPatchChange['type'];
  readonly path: string;
  readonly absolutePath: string;
  readonly before: Buffer | null;
  readonly mode: number | null;
  readonly after: Buffer | null;
  readonly destination?: string;
  readonly destinationAbsolute?: string;
}

export async function applyWorkspacePatch(context: MutationContext, input: z.infer<typeof applyPatchInputSchema>) {
  return withWorkspaceMutationLock(context.workspace, async () => {
    const parsedChanges = parseApplyPatch(input.patch);
    const prepared: PreparedPatchChange[] = [];
    const claimedPaths = new Set<string>();
    let totalBeforeBytes = 0;

    for (const change of parsedChanges) {
      const absolutePath = await resolveWorkspacePath(context.workspace, change.path, {
        operation: 'write',
        mustExist: change.type !== 'add',
      });
      const path = getWorkspaceRelativePath(context.workspace, absolutePath).split(sep).join('/');
      if (claimedPaths.has(path)) throw new Error(`The patch references ${path} more than once. Combine changes to one file into a single Update File block.`);
      claimedPaths.add(path);

      if (change.type === 'add') {
        try {
          await lstat(absolutePath);
          throw new Error(`Add File ${path}: the target already exists.`);
        } catch (error) {
          if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
        }
        const parentInfo = await lstat(dirname(absolutePath));
        if (!parentInfo.isDirectory()) throw new Error(`Add File ${path}: the parent directory does not exist.`);
        const after = Buffer.from(change.content, 'utf8');
        prepared.push({ type: 'add', path, absolutePath, before: null, mode: null, after });
        continue;
      }

      const info = await lstat(absolutePath);
      if (!info.isFile()) throw new Error(`${change.type === 'delete' ? 'Delete' : 'Update'} File ${path}: only regular files are supported.`);
      if (info.size > MAX_TREE_OPERATION_BYTES) throw new Error(`${path} exceeds the patch safety limit.`);
      const before = await readFile(absolutePath);
      totalBeforeBytes += before.byteLength;
      if (totalBeforeBytes > MAX_TREE_OPERATION_BYTES) throw new Error(`Patch snapshots exceed the ${MAX_TREE_OPERATION_BYTES}-byte operation limit.`);

      if (change.type === 'delete') {
        prepared.push({ type: 'delete', path, absolutePath, before, mode: info.mode, after: null });
        continue;
      }

      const originalText = decodeUtf8(before);
      const newline = originalText.includes('\r\n') ? '\r\n' : originalText.includes('\r') ? '\r' : '\n';
      let updatedText = originalText;
      for (const hunk of change.hunks) {
        const oldText = hunk.oldLines.join(newline);
        const newText = hunk.newLines.join(newline);
        const matchIndex = updatedText.indexOf(oldText);
        if (matchIndex < 0) throw new Error(`Update File ${path}: hunk context was not found. Read the latest file and regenerate the patch.`);
        if (updatedText.indexOf(oldText, matchIndex + oldText.length) >= 0) {
          throw new Error(`Update File ${path}: hunk context is ambiguous. Add more context lines.`);
        }
        updatedText = updatedText.slice(0, matchIndex) + newText + updatedText.slice(matchIndex + oldText.length);
      }

      const formattedText = preserveTextFormat(before, updatedText);
      assertTextContent(formattedText);
      const after = Buffer.from(formattedText, 'utf8');
      if (after.byteLength > MAX_MUTATION_BYTES) throw new Error(`Updated ${path} exceeds the ${MAX_MUTATION_BYTES}-byte file limit.`);

      let destination: string | undefined;
      let destinationAbsolute: string | undefined;
      if (change.destination) {
        destinationAbsolute = await resolveWorkspacePath(context.workspace, change.destination, { operation: 'write' });
        destination = getWorkspaceRelativePath(context.workspace, destinationAbsolute).split(sep).join('/');
        if (claimedPaths.has(destination)) throw new Error(`The patch destination ${destination} conflicts with another file operation.`);
        claimedPaths.add(destination);
        try {
          await lstat(destinationAbsolute);
          throw new Error(`Move to ${destination}: the destination already exists.`);
        } catch (error) {
          if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
        }
        const parentInfo = await lstat(dirname(destinationAbsolute));
        if (!parentInfo.isDirectory()) throw new Error(`Move to ${destination}: the parent directory does not exist.`);
        if (destinationAbsolute.startsWith(`${absolutePath}${sep}`)) throw new Error('A file cannot be moved into itself.');
      }

      const expectedHash = input.expectedHashes[path] ?? input.expectedHashes[change.path];
      if (expectedHash !== undefined && sha256(before) !== expectedHash.toLowerCase()) {
        throw new Error(`Stale patch rejected for ${path}. Read the file again and regenerate the patch.`);
      }
      prepared.push({
        type: 'update',
        path,
        absolutePath,
        before,
        mode: info.mode,
        after,
        ...(destination ? { destination } : {}),
        ...(destinationAbsolute ? { destinationAbsolute } : {}),
      });
    }

    const fingerprints = prepared.map((change) => ({
      type: change.type,
      path: change.path,
      destination: change.destination ?? null,
      beforeHash: change.before ? sha256(change.before) : null,
      afterHash: change.after ? sha256(change.after) : null,
    }));
    const fingerprint = approvalFingerprint({ action: 'apply_patch', changes: fingerprints });
    const undoable = totalBeforeBytes <= MAX_MUTATION_BYTES;
    const grant = await context.approval.request({
      action: 'apply_patch',
      summary: `Apply an atomic patch affecting ${prepared.length} files (${prepared.filter((item) => item.type === 'delete').length} deletions).`,
      paths: prepared.flatMap((change) => [change.path, ...(change.destination ? [change.destination] : [])]),
      undoable,
      ...(!undoable ? { warning: `The ${totalBeforeBytes}-byte source snapshots exceed the undo limit.` } : {}),
    }, fingerprint);

    const beforeStates: CurrentPathState[] = [];
    for (const change of prepared) {
      const state = await readCurrentPathState(context.workspace, change.path, 'file');
      const expected = change.before === null ? null : sha256(change.before);
      if (state.exists !== (change.before !== null) || (state.content && sha256(state.content) !== expected)) {
        throw new Error(`The target ${change.path} changed while approval was pending. Patch cancelled.`);
      }
      beforeStates.push(state);
      if (change.destination) {
        const destinationState = await readCurrentPathState(context.workspace, change.destination, 'file');
        if (destinationState.exists) throw new Error(`The destination ${change.destination} was created while approval was pending.`);
        beforeStates.push(destinationState);
      }
    }
    grant.consume(fingerprint);

    try {
      for (const change of prepared) {
        if (change.type === 'add') {
          if (change.after === null) throw new Error(`Patch add ${change.path} has no content.`);
          await atomicCreate(change.absolutePath, change.after);
        } else if (change.type === 'delete') {
          await unlink(change.absolutePath);
        } else if (change.destination && change.destinationAbsolute) {
          if (change.after === null) throw new Error(`Patch update ${change.path} has no replacement content.`);
          await rename(change.absolutePath, change.destinationAbsolute);
          await atomicReplace(change.destinationAbsolute, change.after, change.mode ?? 0o600);
        } else {
          if (change.after === null) throw new Error(`Patch update ${change.path} has no replacement content.`);
          await atomicReplace(change.absolutePath, change.after, change.mode ?? 0o600);
        }
      }
    } catch (error) {
      await applyPathStates(context.workspace, beforeStates).catch((rollbackError: unknown) => {
        throw new Error('Patch application failed and automatic rollback also failed. Inspect the affected paths immediately.', { cause: rollbackError });
      });
      throw new Error('Patch application failed. All affected paths were restored to their pre-patch state.', { cause: error });
    }

    const journalFiles = prepared.flatMap((change) => {
      if (change.type === 'add') {
        return [{ path: change.path, kind: 'file' as const, before: null, beforeMode: null, after: change.after, afterExists: true }];
      }
      if (change.type === 'delete') {
        return [{ path: change.path, kind: 'file' as const, before: change.before, beforeMode: change.mode, after: null, afterExists: false }];
      }
      if (change.destination) {
        return [
          { path: change.path, kind: 'file' as const, before: change.before, beforeMode: change.mode, after: null, afterExists: false },
          { path: change.destination, kind: 'file' as const, before: null, beforeMode: null, after: change.after, afterExists: true },
        ];
      }
      return [{ path: change.path, kind: 'file' as const, before: change.before, beforeMode: change.mode, after: change.after, afterExists: true }];
    });

    let step: JournalStep;
    try {
      step = await context.journal.record('apply_patch', journalFiles,
        undoable ? undefined : `The ${totalBeforeBytes}-byte source snapshots exceed the ${MAX_MUTATION_BYTES}-byte undo snapshot limit.`);
    } catch (error) {
      await applyPathStates(context.workspace, beforeStates).catch((rollbackError: unknown) => {
        throw new Error('The undo journal could not be updated and patch rollback failed. Inspect the affected paths immediately.', { cause: rollbackError });
      });
      throw new Error('The undo journal could not be updated. The patch was rolled back.', { cause: error });
    }

    return {
      action: 'apply_patch' as const,
      changedFiles: prepared.flatMap((change) => [change.path, ...(change.destination ? [change.destination] : [])]),
      bytesWritten: prepared.reduce((total, change) => total + (change.after?.byteLength ?? 0), 0),
      undoable: step.undoable,
      journalId: step.id,
    };
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}