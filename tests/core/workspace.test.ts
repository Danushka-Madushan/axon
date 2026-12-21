import { mkdtemp, mkdir, realpath, rm, symlink, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { isSensitiveRelativePath, isProtectedWritePath, shouldIgnoreDirectory } from '../../src/core/policy.js';
import { createWorkspace, resolveWorkspacePath } from '../../src/core/workspace.js';

describe('workspace path policy', () => {
  let temporaryRoot: string;
  let workspaceRoot: string;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-test-'));
    workspaceRoot = join(temporaryRoot, 'workspace');
    await mkdir(workspaceRoot);
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('canonicalizes a valid workspace root', async () => {
    const workspace = await createWorkspace(workspaceRoot);
    assert.equal(workspace.root, await realpath(workspaceRoot));
  });

  it('allows a normal existing file and a new file path', async () => {
    await writeFile(join(workspaceRoot, 'notes.txt'), 'hello', 'utf8');
    const workspace = await createWorkspace(workspaceRoot);

    assert.equal(
      await resolveWorkspacePath(workspace, 'notes.txt', { mustExist: true }),
      join(workspace.root, 'notes.txt'),
    );
    assert.equal(
      await resolveWorkspacePath(workspace, 'new-folder/new-file.txt', { operation: 'write' }),
      join(workspace.root, 'new-folder', 'new-file.txt'),
    );
  });

  it('rejects parent traversal and absolute paths', async () => {
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, '../outside.txt'), { code: 'PATH_OUTSIDE_WORKSPACE' });
    await assert.rejects(resolveWorkspacePath(workspace, join(temporaryRoot, 'outside.txt')), { code: 'INVALID_PATH' });
  });

  it('rejects symlinks, including links that point outside the workspace', async () => {
    const outside = join(temporaryRoot, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'outside', 'utf8');
    await symlink(outside, join(workspaceRoot, 'linked-outside'), 'junction');
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, 'linked-outside/secret.txt'), { code: 'SYMLINK_NOT_ALLOWED' });
  });

  it('blocks sensitive files case-insensitively while allowing .env.example', async () => {
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, '.Env.production'), { code: 'SENSITIVE_PATH' });
    await assert.rejects(resolveWorkspacePath(workspace, 'keys/ID_RSA'), { code: 'SENSITIVE_PATH' });
    assert.equal(await resolveWorkspacePath(workspace, '.env.example'), join(workspace.root, '.env.example'));
  });

  it('protects Git and axon state from writes', async () => {
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, '.git/config', { operation: 'write' }), { code: 'SENSITIVE_PATH' });
    await assert.rejects(resolveWorkspacePath(workspace, '.axon/state.json', { operation: 'write' }), { code: 'SENSITIVE_PATH' });
    await assert.rejects(resolveWorkspacePath(workspace, '.axon/state.json', { operation: 'write' }), { code: 'SENSITIVE_PATH' });
    await assert.rejects(resolveWorkspacePath(workspace, '.localbridge/state.json', { operation: 'write' }), { code: 'SENSITIVE_PATH' });
  });

  it('rejects a file with multiple hard links by default', async () => {
    const original = join(workspaceRoot, 'original.txt');
    await writeFile(original, 'linked', 'utf8');
    await link(original, join(workspaceRoot, 'second-link.txt'));
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, 'original.txt'), { code: 'HARDLINK_NOT_ALLOWED' });
  });

  it('requires existing targets when requested', async () => {
    const workspace = await createWorkspace(workspaceRoot);

    await assert.rejects(resolveWorkspacePath(workspace, 'missing.txt', { mustExist: true }), { code: 'PATH_NOT_FOUND' });
  });
});

describe('workspace policy helpers', () => {
  it('ignores generated and dependency directories', () => {
    assert.equal(shouldIgnoreDirectory('node_modules'), true);
    assert.equal(shouldIgnoreDirectory('.GIT'), true);
    assert.equal(shouldIgnoreDirectory('src'), false);
  });

  it('detects sensitive paths and protected write paths', () => {
    assert.equal(isSensitiveRelativePath('config/.env.local'), true);
    assert.equal(isSensitiveRelativePath('certs/server.PEM'), true);
    assert.equal(isSensitiveRelativePath('.env.example'), false);
    assert.equal(isProtectedWritePath('.git/hooks/pre-commit'), true);
    assert.equal(isProtectedWritePath('src/index.ts'), false);
  });
});
