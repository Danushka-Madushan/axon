import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApprovalService } from '../../src/core/approval.js';
import { createWorkspace } from '../../src/core/workspace.js';
import {
  redactRemoteUrl,
  validateBranchName,
  validateRevision,
  validateStashRef,
} from '../../src/tools/git-common.js';
import {
  getGitBlame,
  getGitCommitDetails,
  getGitConflictStatus,
  getGitDiffBranch,
  getGitDiffCommit,
  getGitDiffFile,
  getGitDiffStagedScoped,
  getGitFileHistory,
  getGitRemoteInfo,
  getGitShowFile,
  listGitRemotes,
  listGitStashes,
  previewGitClean,
  readGitConflict,
  searchGitLog,
} from '../../src/tools/git-inspect.js';
import {
  abortGitMerge,
  applyGitStash,
  cleanGitUntracked,
  continueGitMerge,
  createGitBranch,
  createGitCommit,
  createGitStash,
  deleteGitBranch,
  dropGitStash,
  fetchGitRemote,
  markGitConflictResolved,
  mergeGitBranch,
  popGitStash,
  pushGitRemote,
  resolveGitConflict,
  restoreGitFiles,
  revertGitCommit,
  stageGitPaths,
  switchGitBranch,
  unstageGitPaths,
} from '../../src/tools/git-mutate.js';

describe('Phase 1 Git engine', () => {
  let temporaryRoot: string;
  let repositoryRoot: string;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;
  let approvedCtx: { workspace: typeof workspace; approval: ApprovalService };
  let deniedCtx: { workspace: typeof workspace; approval: ApprovalService };

  function git(...args: string[]): string {
    return execFileSync('git', ['-C', repositoryRoot, ...args], { encoding: 'utf8' });
  }

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-git-engine-'));
    repositoryRoot = join(temporaryRoot, 'repo');
    await mkdir(join(repositoryRoot, 'src'), { recursive: true });
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
    await writeFile(join(repositoryRoot, '.env'), 'SECRET=topsecret\n', 'utf8');

    git('init', '--quiet', '-b', 'main');
    git('config', 'user.name', 'axon Test');
    git('config', 'user.email', 'axon-test@example.invalid');
    git('config', 'core.autocrlf', 'false');
    git('add', '--all');
    git('commit', '--quiet', '-m', 'initial commit');

    workspace = await createWorkspace(repositoryRoot);
    approvedCtx = {
      workspace,
      approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => true } }),
    };
    deniedCtx = {
      workspace,
      approval: new ApprovalService({ readOnly: false, provider: { confirm: async () => false } }),
    };
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('validates branch names, revisions, stash refs and redacts remote URL credentials', () => {
    assert.equal(validateBranchName('feat/new-engine'), 'feat/new-engine');
    assert.throws(() => validateBranchName('../bad'));
    assert.throws(() => validateBranchName('-flag'));
    assert.throws(() => validateRevision('main..other'));
    assert.throws(() => validateStashRef('main'));
    assert.equal(validateStashRef('stash@{0}'), 'stash@{0}');
    assert.equal(
      redactRemoteUrl('https://user:ghp_1234567890abcdefghij@github.com/org/repo.git'),
      'https://***@github.com/org/repo.git',
    );
    assert.equal(
      redactRemoteUrl('https://example.invalid/repo.git?access_token=private-value&ref=main#password=another-secret'),
      'https://example.invalid/repo.git?access_token=[REDACTED]&ref=main#password=[REDACTED]',
    );
  });

  it('rejects a fetch destination changed while approval is pending', async () => {
    git('remote', 'add', 'origin', 'https://example.invalid/original.git');
    const racingCtx = {
      workspace,
      approval: new ApprovalService({
        readOnly: false,
        provider: {
          confirm: async () => {
            git('remote', 'set-url', 'origin', 'https://example.invalid/replaced.git');
            return true;
          },
        },
      }),
    };
    await assert.rejects(fetchGitRemote(racingCtx, { remote: 'origin', prune: false }), /destination changed while awaiting approval/i);
  });

  it('rejects a push destination changed while approval is pending', async () => {
    git('remote', 'add', 'origin', 'https://example.invalid/original.git');
    const racingCtx = {
      workspace,
      approval: new ApprovalService({
        readOnly: false,
        provider: {
          confirm: async () => {
            git('remote', 'set-url', '--push', 'origin', 'https://example.invalid/replaced.git');
            return true;
          },
        },
      }),
    };
    await assert.rejects(pushGitRemote(racingCtx, { remote: 'origin', setUpstream: false }), /destination changed while awaiting approval/i);
  });

  it('stages, unstages, and commits approved changes while rejecting denials and sensitive paths', async () => {
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

    await assert.rejects(() => stageGitPaths(deniedCtx, { paths: ['src/app.ts'], all: false }));
    await assert.rejects(() => stageGitPaths(approvedCtx, { paths: ['.env'], all: false }));

    await stageGitPaths(approvedCtx, { paths: ['src/app.ts'], all: false });
    const staged = await getGitDiffStagedScoped(workspace, { paths: ['src/app.ts'] });
    assert.match(staged.text, /value = 2/);

    await unstageGitPaths(approvedCtx, { paths: ['src/app.ts'] });
    const afterUnstage = await getGitDiffStagedScoped(workspace, {});
    assert.match(afterUnstage.text, /No visible staged changes/);

    await stageGitPaths(approvedCtx, { paths: ['src/app.ts'], all: false });
    const commitRes = await createGitCommit(approvedCtx, { message: 'update value', allowEmpty: false });
    assert.equal(commitRes.action, 'git_commit');

    const log = await searchGitLog(workspace, { query: 'update value', maxCount: 10 });
    assert.equal(log.commits.length, 1);
  });

  it('does not stage sensitive tracked files through all=true', async () => {
    await writeFile(join(repositoryRoot, '.env'), 'SECRET=changed-value\n', 'utf8');
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 7;\n', 'utf8');
    await stageGitPaths(approvedCtx, { all: true });
    const stagedNames = git('diff', '--cached', '--name-only').split(/\r?\n/).filter(Boolean);
    assert.deepEqual(stagedNames, ['src/app.ts']);
    assert.equal(git('diff', '--cached', '--name-only', '--', '.env').trim(), '');
  });

  it('blocks repository-wide commits from a nested workspace', async () => {
    const nestedWorkspace = await createWorkspace(join(repositoryRoot, 'src'));
    const nestedContext = { workspace: nestedWorkspace, approval: approvedCtx.approval };
    await assert.rejects(
      () => createGitCommit(nestedContext, { message: 'must not commit parent repository', allowEmpty: false }),
      /repository root as the Axon workspace/,
    );
  });

  it('creates, switches, and deletes branches safely', async () => {
    await createGitBranch(approvedCtx, { name: 'feat/test', switchTo: true });
    assert.equal(git('branch', '--show-current').trim(), 'feat/test');

    await assert.rejects(() => deleteGitBranch(approvedCtx, { name: 'feat/test', force: false }));
    await switchGitBranch(approvedCtx, { name: 'main' });
    await deleteGitBranch(approvedCtx, { name: 'feat/test', force: false });
  });

  it('lists and inspects remotes with credentials redacted', async () => {
    git('remote', 'add', 'origin', 'https://token:secret123@example.com/repo.git');
    const remotes = await listGitRemotes(workspace);
    assert.equal(remotes.remotes.length, 1);
    assert.equal(remotes.remotes[0]?.fetchUrl, 'https://***@example.com/repo.git');

    const info = await getGitRemoteInfo(workspace, { remote: 'origin' });
    assert.equal(info.name, 'origin');
    assert.equal(info.fetchUrl, 'https://***@example.com/repo.git');
    await assert.rejects(
      () => pushGitRemote(deniedCtx, { remote: 'origin', setUpstream: false }),
      /did not approve this operation/,
    );
  });

  it('supports diff/history/blame/commit-details/show-file inspection', async () => {
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    const fileDiff = await getGitDiffFile(workspace, { path: 'src/app.ts', staged: false });
    assert.match(fileDiff.text, /value = 2/);

    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'second commit');

    const branchDiff = await getGitDiffBranch(workspace, { base: 'HEAD~1', target: 'HEAD' });
    assert.match(branchDiff.text, /value = 2/);

    const commitDiff = await getGitDiffCommit(workspace, { commit: 'HEAD' });
    assert.match(commitDiff.text, /value = 2/);

    const history = await getGitFileHistory(workspace, { path: 'src/app.ts', maxCount: 5 });
    assert.equal(history.commits.length, 2);

    const blame = await getGitBlame(workspace, { path: 'src/app.ts' });
    assert.equal(blame.lines.length, 1);

    const details = await getGitCommitDetails(workspace, { commit: 'HEAD', includePatch: true });
    assert.equal(details.subject, 'second commit');
    assert.ok(details.patch?.includes('value = 2'));

    const oldContent = await getGitShowFile(workspace, { revision: 'HEAD~1', path: 'src/app.ts' });
    assert.match(oldContent.content, /value = 1/);
  });

  it('creates, lists, applies, pops, and drops stashes', async () => {
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 99;\n', 'utf8');
    await createGitStash(approvedCtx, { message: 'wip', includeUntracked: false });

    const list1 = await listGitStashes(workspace);
    assert.equal(list1.stashes.length, 1);

    await applyGitStash(approvedCtx, { ref: 'stash@{0}' });
    assert.match(await readFile(join(repositoryRoot, 'src', 'app.ts'), 'utf8'), /99/);

    await restoreGitFiles(approvedCtx, { paths: ['src/app.ts'], source: 'HEAD', staged: false });
    await popGitStash(approvedCtx, { ref: 'stash@{0}' });
    assert.equal((await listGitStashes(workspace)).stashes.length, 0);

    await createGitStash(approvedCtx, { message: 'drop-me', includeUntracked: false });
    await dropGitStash(approvedCtx, { ref: 'stash@{0}' });
    assert.equal((await listGitStashes(workspace)).stashes.length, 0);
  });

  it('detects, reads, resolves, and completes merge conflicts', async () => {
    await createGitBranch(approvedCtx, { name: 'side', switchTo: true });
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 20;\n', 'utf8');
    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'side change');

    await switchGitBranch(approvedCtx, { name: 'main' });
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 10;\n', 'utf8');
    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'main change');

    await mergeGitBranch(approvedCtx, { source: 'side', noFf: false, squash: false });
    const status = await getGitConflictStatus(workspace);
    assert.equal(status.mergeInProgress, true);
    assert.equal(status.unmerged[0]?.path, 'src/app.ts');

    const conflict = await readGitConflict(workspace, { path: 'src/app.ts' });
    assert.match(conflict.ours ?? '', /10/);
    assert.match(conflict.theirs ?? '', /20/);

    await assert.rejects(() => markGitConflictResolved(approvedCtx, { path: 'src/app.ts' }));
    await resolveGitConflict(approvedCtx, { path: 'src/app.ts', mode: 'content', content: 'export const value = 30;\n' });
    await continueGitMerge(approvedCtx, { message: 'merge side' });

    const finalStatus = await getGitConflictStatus(workspace);
    assert.equal(finalStatus.mergeInProgress, false);
  });

  it('rejects a conflict target replaced by a symlink while approval is pending', async (t) => {
    const targetPath = join(repositoryRoot, 'src', 'app.ts');
    const outsidePath = join(temporaryRoot, 'outside.txt');
    const probePath = join(temporaryRoot, 'symlink-probe');
    await writeFile(outsidePath, 'must remain unchanged', 'utf8');
    try {
      await symlink(outsidePath, probePath);
      await unlink(probePath);
    } catch {
      t.skip('Symlink creation is unavailable on this platform/account.');
      return;
    }
    const racingContext = {
      workspace,
      approval: new ApprovalService({
        readOnly: false,
        provider: {
          confirm: async () => {
            await unlink(targetPath);
            await symlink(outsidePath, targetPath);
            return true;
          },
        },
      }),
    };
    await assert.rejects(
      () => resolveGitConflict(racingContext, { path: 'src/app.ts', mode: 'content', content: 'attacker-controlled write' }),
      /symbolic links are blocked|changed after approval/i,
    );
    assert.equal(await readFile(outsidePath, 'utf8'), 'must remain unchanged');
  });

  it('aborts an in-progress merge only after local approval', async () => {
    await createGitBranch(approvedCtx, { name: 'abort-side', switchTo: true });
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 20;\n', 'utf8');
    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'abort side change');
    await switchGitBranch(approvedCtx, { name: 'main' });
    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 10;\n', 'utf8');
    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'abort main change');
    await mergeGitBranch(approvedCtx, { source: 'abort-side', noFf: false, squash: false });
    assert.equal((await getGitConflictStatus(workspace)).mergeInProgress, true);
    await abortGitMerge(approvedCtx);
    assert.equal((await getGitConflictStatus(workspace)).mergeInProgress, false);
    assert.match(await readFile(join(repositoryRoot, 'src', 'app.ts'), 'utf8'), /value = 10/);
  });

  it('previews and cleans only exact approved untracked paths, and supports revert', async () => {
    await writeFile(join(repositoryRoot, 'temp.txt'), 'remove me\n', 'utf8');
    const preview = await previewGitClean(workspace, { includeDirectories: false });
    assert.deepEqual(preview.paths, ['temp.txt']);

    await assert.rejects(() => cleanGitUntracked(approvedCtx, {
      includeDirectories: false,
      paths: ['temp.txt'],
      previewHash: '0'.repeat(64),
    }));

    await cleanGitUntracked(approvedCtx, {
      includeDirectories: false,
      paths: preview.paths,
      previewHash: preview.previewHash,
    });
    const after = await previewGitClean(workspace, { includeDirectories: false });
    assert.equal(after.paths.length, 0);

    await writeFile(join(repositoryRoot, 'src', 'app.ts'), 'export const value = 5;\n', 'utf8');
    git('add', 'src/app.ts');
    git('commit', '--quiet', '-m', 'change to revert');
    await revertGitCommit(approvedCtx, { commit: 'HEAD', noCommit: false });
    assert.match(await readFile(join(repositoryRoot, 'src', 'app.ts'), 'utf8'), /value = 1/);
  });

  it('rejects clean when the untracked set changes during the approval prompt', async () => {
    await writeFile(join(repositoryRoot, 'before.txt'), 'previewed\n', 'utf8');
    const preview = await previewGitClean(workspace, { includeDirectories: false });
    const racingApproval = new ApprovalService({
      readOnly: false,
      provider: {
        confirm: async () => {
          await writeFile(join(repositoryRoot, 'arrived-during-approval.txt'), 'late file\n', 'utf8');
          return true;
        },
      },
    });
    await assert.rejects(
      () => cleanGitUntracked(
        { workspace, approval: racingApproval },
        { includeDirectories: false, paths: preview.paths, previewHash: preview.previewHash },
      ),
      /changed while awaiting approval/,
    );
    assert.equal(await readFile(join(repositoryRoot, 'before.txt'), 'utf8'), 'previewed\n');
    assert.equal(await readFile(join(repositoryRoot, 'arrived-during-approval.txt'), 'utf8'), 'late file\n');
  });
});
