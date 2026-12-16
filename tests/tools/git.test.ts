import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  getGitBranches,
  getGitDiff,
  getGitLog,
  getGitShow,
  getGitStagedDiff,
  getGitStatus,
} from '../../src/tools/git.js';

describe('read-only Git tools', () => {
  let temporaryRoot: string;
  let repositoryRoot: string;
  let workspaceRoot: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;

  function git(...args: string[]): string {
    return execFileSync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  }

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'localbridge-git-'));
    repositoryRoot = join(temporaryRoot, 'repository');
    workspaceRoot = join(repositoryRoot, 'nested-project');
    await mkdir(join(workspaceRoot, 'src'), { recursive: true });
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
    await writeFile(join(workspaceRoot, '.env'), 'TOKEN=initial-secret\n', 'utf8');
    await writeFile(join(repositoryRoot, 'outside-workspace.txt'), 'outside initial\n', 'utf8');

    git('init', '--quiet');
    git('config', 'user.name', 'LocalBridge Test');
    git('config', 'user.email', 'localbridge-test@example.invalid');
    git('config', 'core.autocrlf', 'false');
    git('add', '--all');
    git('commit', '--quiet', '-m', 'initial commit');
    workspace = await createWorkspace(workspaceRoot);
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('scopes status to the nested workspace and hides secret paths', async () => {
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    await writeFile(join(workspaceRoot, '.env'), 'TOKEN=changed-secret\n', 'utf8');
    await writeFile(join(repositoryRoot, 'outside-workspace.txt'), 'outside changed\n', 'utf8');

    const status = await getGitStatus(workspace);
    assert.equal(status.entries.length, 1);
    assert.equal(status.entries[0]?.path, 'src/app.ts');
    assert.equal(status.clean, false);
  });

  it('returns branch information and bounded commit metadata', async () => {
    const branches = await getGitBranches(workspace);
    const log = await getGitLog(workspace, 10);

    assert.ok(branches.branches.length >= 1);
    assert.equal(branches.current.length > 0, true);
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0]?.subject, 'initial commit');
  });

  it('excludes sensitive and out-of-workspace contents from unstaged diffs', async () => {
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    await writeFile(join(workspaceRoot, '.env'), 'TOKEN=changed-secret\n', 'utf8');
    await writeFile(join(repositoryRoot, 'outside-workspace.txt'), 'outside changed\n', 'utf8');

    const diff = await getGitDiff(workspace);
    assert.match(diff.text, /value = 2/);
    assert.doesNotMatch(diff.text, /changed-secret/);
    assert.doesNotMatch(diff.text, /outside changed/);
    assert.equal(diff.hiddenSensitivePaths, 1);
  });

  it('returns staged diffs without including unstaged changes', async () => {
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    git('add', 'nested-project/src/app.ts');
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 3;\n', 'utf8');

    const staged = await getGitStagedDiff(workspace);
    assert.match(staged.text, /value = 2/);
    assert.doesNotMatch(staged.text, /value = 3/);
  });

  it('hides a staged rename when either the source or destination is sensitive', async () => {
    git('mv', 'nested-project/.env', 'nested-project/src/config.txt');

    const staged = await getGitStagedDiff(workspace);
    assert.doesNotMatch(staged.text, /initial-secret/);
    assert.ok(staged.hiddenSensitivePaths >= 1);
  });

  it('shows a revision while filtering sensitive paths', async () => {
    await writeFile(join(workspaceRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    await writeFile(join(workspaceRoot, '.env'), 'TOKEN=committed-secret\n', 'utf8');
    git('add', '--all');
    git('commit', '--quiet', '-m', 'update source and environment');

    const shown = await getGitShow(workspace, 'HEAD');
    assert.match(shown.text, /value = 2/);
    assert.doesNotMatch(shown.text, /committed-secret/);
    assert.equal(shown.hiddenSensitivePaths, 1);
  });

  it('hides a committed rename from a secret source filename', async () => {
    git('mv', 'nested-project/.env', 'nested-project/src/config.txt');
    git('commit', '--quiet', '-m', 'rename secret file');

    const shown = await getGitShow(workspace, 'HEAD');
    assert.doesNotMatch(shown.text, /initial-secret/);
    assert.ok(shown.hiddenSensitivePaths >= 1);
  });

  it('rejects revision strings that could be interpreted as options or ranges', async () => {
    await assert.rejects(getGitShow(workspace, '--output=/tmp/file'), /Invalid revision/i);
    await assert.rejects(getGitShow(workspace, 'HEAD..main'), /Invalid revision/i);
  });
});