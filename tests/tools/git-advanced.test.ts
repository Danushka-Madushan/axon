import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApprovalService } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  checkGitRepo,
  createGitTag,
  createGitWorktree,
  deleteGitTag,
  getGitRepoSummary,
  getGitSubmoduleStatus,
  listGitTags,
  listGitWorktrees,
  startGitBisect,
  updateGitSubmodules,
} from '../../src/tools/git-advanced.js';
import {
  checkWorkspaceRelease,
  compareWorkspaceCheckpoint,
  createWorkspaceCheckpoint,
  createWorkspaceFeatureBranch,
  listWorkspaceCheckpoints,
  prepareWorkspacePr,
  restoreWorkspaceCheckpoint,
} from '../../src/tools/workspace-lifecycle.js';

describe('Phase 4 advanced Git and workspace lifecycle', () => {
  let root: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;
  let approvedCtx: { workspace: typeof workspace; approval: ApprovalService };

  function git(...args: string[]): string {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'axon-git-adv-'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'adv-app', version: '1.2.3' }), 'utf8');
    await writeFile(join(root, 'CHANGELOG.md'), '# Changelog\n', 'utf8');
    await writeFile(join(root, 'app.txt'), 'v1\n', 'utf8');

    git('init', '--quiet', '-b', 'main');
    git('config', 'user.name', 'axon Test');
    git('config', 'user.email', 'axon-test@example.invalid');
    git('config', 'core.autocrlf', 'false');
    git('add', '--all');
    git('commit', '--quiet', '-m', 'initial');

    workspace = await createWorkspace(root);
    approvedCtx = {
      workspace,
      approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates, lists, and deletes tags', async () => {
    await createGitTag(approvedCtx, { name: 'v1.2.3', target: 'HEAD', message: 'release 1.2.3' });
    const tags = await listGitTags(workspace, { pattern: 'v*' });
    assert.equal(tags.tags.length, 1);
    assert.equal(tags.tags[0]?.name, 'v1.2.3');

    await deleteGitTag(approvedCtx, { name: 'v1.2.3' });
    assert.equal((await listGitTags(workspace)).tags.length, 0);
  });

  it('lists worktrees, checks repo integrity, and summarizes repo state', async () => {
    const worktrees = await listGitWorktrees(workspace);
    assert.equal(worktrees.worktrees.length, 1);

    const check = await checkGitRepo(workspace);
    assert.equal(check.ok, true);

    const summary = await getGitRepoSummary(workspace);
    assert.equal(summary.branch, 'main');
    assert.equal(summary.clean, true);
    assert.equal(summary.recentCommits.length, 1);
  });

  it('blocks repository-wide tag and bisect mutations from nested workspaces', async () => {
    const nestedRoot = join(root, 'nested');
    await mkdir(nestedRoot);
    const nestedWorkspace = await createWorkspace(nestedRoot);
    const nestedCtx = { workspace: nestedWorkspace, approval: approvedCtx.approval };

    await assert.rejects(createGitTag(nestedCtx, { name: 'v1.2.4', target: 'HEAD' }), /entire repository/i);
    await assert.rejects(startGitBisect(nestedCtx, { bad: 'HEAD', good: 'HEAD' }), /entire repository/i);
  });

  it('preserves submodule paths containing spaces', async () => {
    const source = join(root, 'submodule-source');
    await mkdir(source);
    execFileSync('git', ['-C', source, 'init', '--quiet', '-b', 'main']);
    execFileSync('git', ['-C', source, 'config', 'user.name', 'axon Test']);
    execFileSync('git', ['-C', source, 'config', 'user.email', 'axon-test@example.invalid']);
    await writeFile(join(source, 'module.txt'), 'submodule content\n', 'utf8');
    execFileSync('git', ['-C', source, 'add', '--all']);
    execFileSync('git', ['-C', source, 'commit', '--quiet', '-m', 'submodule initial']);
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'modules/with spaces');
    git('add', '.gitmodules', 'modules/with spaces');
    git('commit', '--quiet', '-m', 'add submodule');

    const status = await getGitSubmoduleStatus(workspace);
    assert.equal(status.submodules.length, 1);
    assert.equal(status.submodules[0]?.path, 'modules/with spaces');

    git('config', '--local', 'submodule."modules/with spaces".update', '!false');
    await rm(join(root, 'modules', 'with spaces'), { recursive: true, force: true });
    const updated = await updateGitSubmodules(approvedCtx, { paths: ['modules/with spaces'], init: true });
    assert.match(updated.summary, /Updated 1 submodule/);
  });

  it('creates feature branches, prepares local PR summaries, and runs release checks', async () => {
    await createWorkspaceFeatureBranch(approvedCtx, { name: 'feat/demo' });
    await writeFile(join(root, 'app.txt'), 'v2\n', 'utf8');
    git('add', 'app.txt');
    git('commit', '--quiet', '-m', 'add v2');

    const pr = await prepareWorkspacePr(workspace, { base: 'main' });
    assert.equal(pr.head, 'feat/demo');
    assert.equal(pr.commitCount, 1);
    assert.equal(pr.suggestedTitle, 'add v2');
    await assert.rejects(prepareWorkspacePr(workspace, { base: 'missing-base' }));

    const release = await checkWorkspaceRelease(workspace);
    assert.equal(release.ready, false);
    assert.equal(release.version, '1.2.3');
    assert.equal(release.hasChangelog, true);
    assert.equal(release.checks.find((check) => check.name === 'tests-verified')?.passed, false);
    assert.equal(release.checks.find((check) => check.name === 'build-verified')?.passed, false);
  });

  it('creates, lists, compares, and restores checkpoints', async () => {
    await writeFile(join(root, 'app.txt'), 'checkpoint-state\n', 'utf8');
    await createWorkspaceCheckpoint(approvedCtx, { label: 'before-refactor', includeUntracked: true });

    const list = await listWorkspaceCheckpoints(workspace);
    assert.equal(list.checkpoints.length, 1);
    assert.equal(list.checkpoints[0]?.label, 'before-refactor');

    const ref = list.checkpoints[0]!.ref;
    assert.match(ref, /^[a-f0-9]{40,64}$/i);
    await writeFile(join(root, 'later.txt'), 'separate stash\n', 'utf8');
    git('stash', 'push', '--include-untracked', '-m', 'ordinary user stash');
    const compare = await compareWorkspaceCheckpoint(workspace, { ref });
    assert.match(compare.diff, /checkpoint-state/);

    await restoreWorkspaceCheckpoint(approvedCtx, { ref });
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /checkpoint-state/);
  });

  it('rejects ordinary Git stashes as workspace checkpoints', async () => {
    await writeFile(join(root, 'ordinary.txt'), 'not an Axon checkpoint\n', 'utf8');
    git('stash', 'push', '--include-untracked', '-m', 'ordinary user stash');
    const hash = git('rev-parse', 'stash@{0}').trim();
    await assert.rejects(compareWorkspaceCheckpoint(workspace, { ref: hash }), /not an Axon checkpoint/);
    await assert.rejects(restoreWorkspaceCheckpoint(approvedCtx, { ref: hash }), /not an Axon checkpoint/);
  });

  it('does not report an empty stash operation as a created checkpoint', async () => {
    await assert.rejects(
      createWorkspaceCheckpoint(approvedCtx, { label: 'empty-checkpoint', includeUntracked: true }),
      /No checkpoint was created/,
    );
    assert.equal((await listWorkspaceCheckpoints(workspace)).checkpoints.length, 0);
  });

  it('requires the configured workspace to be the repository root for checkpoint mutations', async () => {
    await writeFile(join(root, 'app.txt'), 'checkpoint for root\n', 'utf8');
    await createWorkspaceCheckpoint(approvedCtx, { label: 'root-checkpoint', includeUntracked: true });
    const ref = (await listWorkspaceCheckpoints(workspace)).checkpoints[0]!.ref;
    const nestedPath = join(root, 'nested-workspace');
    await mkdir(nestedPath);
    const nestedWorkspace = await createWorkspace(nestedPath);
    const nestedCtx = { ...approvedCtx, workspace: nestedWorkspace };
    await assert.rejects(
      createWorkspaceCheckpoint(nestedCtx, { label: 'nested-checkpoint', includeUntracked: true }),
      /repository root/,
    );
    await assert.rejects(restoreWorkspaceCheckpoint(nestedCtx, { ref }), /repository root/);
  });

  it('revalidates worktree paths after approval before running Git', async (t) => {
    const parent = join(root, 'worktree-parent');
    const parked = join(root, 'worktree-parent-original');
    const outside = await mkdtemp(join(tmpdir(), 'axon-worktree-outside-'));
    await mkdir(parent);
    await rename(parent, parked);
    try {
      await symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
      await rm(parent, { recursive: true, force: true });
      await rename(parked, parent);
    } catch {
      await rm(parent, { recursive: true, force: true });
      await rename(parked, parent).catch(() => undefined);
      await rm(outside, { recursive: true, force: true });
      t.skip('Directory symlinks are unavailable on this platform or account.');
      return;
    }

    const approval = new ApprovalService({
      readOnly: false,
      provider: {
        confirm: async () => {
          await rename(parent, parked);
          await symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
          return true;
        },
      },
    });
    try {
      await assert.rejects(
        createGitWorktree({ workspace, approval }, { path: 'worktree-parent/target', revision: 'HEAD' }),
        /outside|workspace|changed/i,
      );
    } finally {
      await rm(parent, { recursive: true, force: true });
      await rename(parked, parent).catch(() => undefined);
      await rm(outside, { recursive: true, force: true });
    }
  });
});
