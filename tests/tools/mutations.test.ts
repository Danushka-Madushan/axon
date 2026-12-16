import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApprovalDeniedError, ApprovalService, type ApprovalProvider, type ApprovalRequest, approvalFingerprint } from '../../src/core/approval.js';
import { UndoJournal } from '../../src/core/journal.js';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  applyWorkspacePatch,
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceDirectory,
  deleteWorkspaceFile,
  editWorkspaceFile,
  moveWorkspacePath,
  undoWorkspaceEdit,
  writeWorkspaceFile,
} from '../../src/tools/mutations.js';

describe('approved workspace mutations', () => {
  let temporaryRoot: string;
  let workspaceRoot: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;
  let requests: ApprovalRequest[];
  let context: {
    workspace: Awaited<ReturnType<typeof createWorkspace>>;
    approval: ApprovalService;
    journal: UndoJournal;
  };

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-mutations-'));
    workspaceRoot = join(temporaryRoot, 'workspace');
    await mkdir(join(workspaceRoot, 'src'), { recursive: true });
    await writeFile(join(workspaceRoot, 'src', 'example.txt'), 'first\r\nsecond', 'utf8');
    workspace = await createWorkspace(workspaceRoot);
    requests = [];
    const provider: ApprovalProvider = {
      confirm: async (request) => {
        requests.push(request);
        return true;
      },
    };
    context = {
      workspace,
      approval: new ApprovalService({ readOnly: false, provider }),
      journal: new UndoJournal(workspace.root, join(temporaryRoot, 'state')),
    };
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('overwrites only with the current hash and preserves line endings/final-newline state', async () => {
    const path = join(workspaceRoot, 'src', 'example.txt');
    const before = await readFile(path);
    const result = await writeWorkspaceFile(context, {
      path: 'src/example.txt',
      content: 'changed\ncontent\n',
      expectedHash: createHash('sha256').update(before).digest('hex'),
    });
    const after = await readFile(path);

    assert.equal(after.toString('utf8'), 'changed\r\ncontent');
    assert.equal(result.sha256, createHash('sha256').update(after).digest('hex'));
    assert.equal(result.undoable, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.action, 'write_file');
    assert.equal((await context.journal.latest())?.id, result.journalId);
  });

  it('preserves a UTF-8 BOM when overwriting', async () => {
    const path = join(workspaceRoot, 'src', 'bom.txt');
    const initial = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('old\n', 'utf8')]);
    await writeFile(path, initial);
    const result = await writeWorkspaceFile(context, {
      path: 'src/bom.txt',
      content: 'new\n',
      expectedHash: createHash('sha256').update(initial).digest('hex'),
    });
    const after = await readFile(path);

    assert.deepEqual([...after.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(after.toString('utf8').includes('new'), true);
    assert.equal(result.undoable, true);
  });

  it('deletes a file with owner approval and restores it through undo', async () => {
    const path = join(workspaceRoot, 'src', 'example.txt');
    const original = await readFile(path);
    const result = await deleteWorkspaceFile(context, { path: 'src/example.txt' });
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    assert.equal(result.undoable, true);

    const undone = await undoWorkspaceEdit(context);
    assert.deepEqual(await readFile(path), original);
    assert.equal(undone.action, 'undo_edit');
    assert.equal(await context.journal.latest(), null);
  });

  it('requires recursive=true before deleting a non-empty directory', async () => {
    await assert.rejects(deleteWorkspaceDirectory(context, { path: 'src', recursive: false }), /recursive=true/i);
    assert.equal(requests.length, 0);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
  });

  it('blocks directory deletion when a secret file exists below it', async () => {
    await writeFile(join(workspaceRoot, 'src', '.env.local'), 'TOKEN=inside-secret', 'utf8');
    await assert.rejects(deleteWorkspaceDirectory(context, { path: 'src', recursive: true }), /sensitive/i);
    assert.equal(requests.length, 0);
  });

  it('deletes a directory tree and restores its files with one undo step', async () => {
    await mkdir(join(workspaceRoot, 'src', 'nested'));
    await writeFile(join(workspaceRoot, 'src', 'nested', 'child.txt'), 'child content', 'utf8');
    const result = await deleteWorkspaceDirectory(context, { path: 'src', recursive: true });
    await assert.rejects(stat(join(workspaceRoot, 'src')), { code: 'ENOENT' });
    assert.equal(result.undoable, true);

    await undoWorkspaceEdit(context);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
    assert.equal(await readFile(join(workspaceRoot, 'src', 'nested', 'child.txt'), 'utf8'), 'child content');
  });

  it('moves a file without overwriting and restores the original path through undo', async () => {
    const result = await moveWorkspacePath(context, { source: 'src/example.txt', destination: 'src/renamed.txt' });
    assert.equal(await readFile(join(workspaceRoot, 'src', 'renamed.txt'), 'utf8'), 'first\r\nsecond');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'example.txt')), { code: 'ENOENT' });
    assert.equal(result.undoable, true);

    await undoWorkspaceEdit(context);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'renamed.txt')), { code: 'ENOENT' });
  });

  it('moves a directory tree with one undo step', async () => {
    await mkdir(join(workspaceRoot, 'src', 'nested'));
    await writeFile(join(workspaceRoot, 'src', 'nested', 'child.txt'), 'child content', 'utf8');
    await moveWorkspacePath(context, { source: 'src/nested', destination: 'src/renamed-nested' });
    assert.equal(await readFile(join(workspaceRoot, 'src', 'renamed-nested', 'child.txt'), 'utf8'), 'child content');

    await undoWorkspaceEdit(context);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'nested', 'child.txt'), 'utf8'), 'child content');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'renamed-nested')), { code: 'ENOENT' });
  });

  it('applies a multi-file patch as one approved transaction and undoes it atomically', async () => {
    await writeFile(join(workspaceRoot, 'src', 'remove.txt'), 'remove me', 'utf8');
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/example.txt',
      '@@',
      ' first',
      '-second',
      '+second updated',
      '*** Add File: src/added.txt',
      '+added content',
      '*** Delete File: src/remove.txt',
      '*** End Patch',
    ].join('\n');

    const result = await applyWorkspacePatch(context, { patch, expectedHashes: {} });
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond updated');
    assert.equal(await readFile(join(workspaceRoot, 'src', 'added.txt'), 'utf8'), 'added content\n');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'remove.txt')), { code: 'ENOENT' });
    assert.equal(result.undoable, true);

    await undoWorkspaceEdit(context);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'added.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(join(workspaceRoot, 'src', 'remove.txt'), 'utf8'), 'remove me');
  });

  it('supports moving a file with Update File / Move to and undoing the move', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/example.txt',
      '*** Move to: src/moved.txt',
      '@@',
      ' first',
      '-second',
      '+second moved',
      '*** End Patch',
    ].join('\n');
    await applyWorkspacePatch(context, { patch, expectedHashes: {} });

    assert.equal(await readFile(join(workspaceRoot, 'src', 'moved.txt'), 'utf8'), 'first\r\nsecond moved');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'example.txt')), { code: 'ENOENT' });
    await undoWorkspaceEdit(context);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
    await assert.rejects(stat(join(workspaceRoot, 'src', 'moved.txt')), { code: 'ENOENT' });
  });

  it('rejects stale patch hashes before requesting approval', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/example.txt',
      '@@',
      '-first',
      '+changed',
      '*** End Patch',
    ].join('\n');
    await assert.rejects(applyWorkspacePatch(context, {
      patch,
      expectedHashes: { 'src/example.txt': '0'.repeat(64) },
    }), /Stale patch rejected/);
    assert.equal(requests.length, 0);
  });

  it('rejects an undo when a file was changed by another application', async () => {
    await createWorkspaceFile(context, { path: 'src/new.txt', content: 'created' });
    await writeFile(join(workspaceRoot, 'src', 'new.txt'), 'changed outside LocalBridge', 'utf8');
    await assert.rejects(undoWorkspaceEdit(context), /Undo conflict/i);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'new.txt'), 'utf8'), 'changed outside LocalBridge');
  });

  it('rejects a stale hash before requesting local approval', async () => {
    await assert.rejects(writeWorkspaceFile(context, {
      path: 'src/example.txt',
      content: 'stale overwrite',
      expectedHash: '0'.repeat(64),
    }), /Stale write rejected/);

    assert.equal(requests.length, 0);
    assert.equal(await readFile(join(workspaceRoot, 'src', 'example.txt'), 'utf8'), 'first\r\nsecond');
  });

  it('rejects non-unique exact edits without asking for approval', async () => {
    const path = join(workspaceRoot, 'src', 'duplicate.txt');
    await writeFile(path, 'same\nsame\n', 'utf8');
    const before = await readFile(path);
    await assert.rejects(editWorkspaceFile(context, {
      path: 'src/duplicate.txt',
      oldString: 'same',
      newString: 'new',
      expectedHash: createHash('sha256').update(before).digest('hex'),
    }), /ambiguous/i);
    assert.equal(requests.length, 0);
  });

  it('performs a unique exact edit and records a one-step snapshot', async () => {
    const path = join(workspaceRoot, 'src', 'example.txt');
    const before = await readFile(path);
    const result = await editWorkspaceFile(context, {
      path: 'src/example.txt',
      oldString: 'first\nsecond',
      newString: 'first edited\nsecond',
      expectedHash: createHash('sha256').update(before).digest('hex'),
    });

    assert.equal(await readFile(path, 'utf8'), 'first edited\r\nsecond');
    assert.equal((await context.journal.latest())?.action, 'edit_file');
    assert.equal(result.undoable, true);
  });

  it('creates files exclusively and refuses to overwrite an existing file', async () => {
    const result = await createWorkspaceFile(context, { path: 'src/new.txt', content: 'new file\n' });
    assert.equal(await readFile(join(workspaceRoot, 'src', 'new.txt'), 'utf8'), 'new file\n');
    assert.equal(result.action, 'create_file');

    await assert.rejects(createWorkspaceFile(context, { path: 'src/new.txt', content: 'replacement' }), /already exists/i);
  });

  it('creates one directory and records it as the latest operation', async () => {
    const result = await createWorkspaceDirectory(context, { path: 'src/new-folder' });
    assert.equal((await stat(join(workspaceRoot, 'src', 'new-folder'))).isDirectory(), true);
    assert.equal((await context.journal.latest())?.action, 'create_directory');
    assert.equal(result.undoable, true);
  });

  it('blocks protected and sensitive paths before owner approval', async () => {
    await assert.rejects(createWorkspaceFile(context, { path: '.env.local', content: 'TOKEN=secret' }), /sensitive/i);
    await assert.rejects(createWorkspaceFile(context, { path: '.git/config', content: 'bad' }), /sensitive/i);
    assert.equal(requests.length, 0);
  });

  it('rejects local mutations in read-only mode', async () => {
    const readonly = new ApprovalService({ readOnly: true });
    await assert.rejects(readonly.request({ action: 'create_file', summary: 'test', paths: ['x'], undoable: true }, 'a'), ApprovalDeniedError);
  });

  it('binds approval grants to exact arguments and allows one use only', async () => {
    const fingerprint = approvalFingerprint({ path: 'src/example.txt', content: 'new' });
    const grant = await context.approval.request({ action: 'write_file', summary: 'test', paths: ['src/example.txt'], undoable: true }, fingerprint);
    assert.throws(() => grant.consume('different'), ApprovalDeniedError);
    grant.consume(fingerprint);
    assert.throws(() => grant.consume(fingerprint), ApprovalDeniedError);
  });
});