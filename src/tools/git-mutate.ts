import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { z } from 'zod';
import { approvalFingerprint } from '../core/approval.js';
import { resolveWorkspacePath } from '../core/workspace.js';
import {
  assertNoCompetingOperation,
  assertWorkspaceIsRepositoryRoot,
  getCurrentBranchName,
  getGitRepoContext,
  getOperationState,
  getUnmergedPaths,
  redactGitOutput,
  redactRemoteUrl,
  runGit,
  truncateOutput,
  validateBranchName,
  validateCommitMessage,
  validateRemoteName,
  validateRevision,
  validateStashRef,
  validateWorkspaceGitPath,
  type GitEngineContext,
} from './git-common.js';
import { previewGitClean } from './git-inspect.js';

async function revalidateApprovedGitPaths(
  ctx: GitEngineContext,
  expectedRepoRoot: string,
  targets: readonly { inputPath: string; localPath: string; repoPath: string }[],
): Promise<void> {
  const currentRepo = await getGitRepoContext(ctx.workspace);
  if (currentRepo.root !== expectedRepoRoot) {
    throw new Error('Git repository root changed after approval. Review and approve the operation again.');
  }
  for (const target of targets) {
    const current = await validateWorkspaceGitPath(ctx.workspace, currentRepo, target.inputPath, { mustExist: false });
    if (current.localPath !== target.localPath || current.repoPath !== target.repoPath) {
      throw new Error('Git operation path changed after approval. Review and approve the operation again.');
    }
  }
}

async function getRemoteUrls(repoRoot: string, remote: string, direction: 'fetch' | 'push'): Promise<string[]> {
  const args = ['remote', 'get-url', ...(direction === 'push' ? ['--push'] : []), '--all', remote];
  const result = await runGit(repoRoot, args);
  const urls = result.stdout.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new Error(`Remote "${remote}" has no ${direction} URL.`);
  return urls;
}

// Input schemas
export const gitStageInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).max(200).optional(),
  all: z.boolean().default(false),
});

export const gitUnstageInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(200),
});

export const gitCommitInputSchema = z.object({
  message: z.string().min(1).max(10_000),
  allowEmpty: z.boolean().default(false),
});

export const gitBranchCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  startPoint: z.string().trim().min(1).max(128).optional(),
  switchTo: z.boolean().default(false),
});

export const gitBranchSwitchInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
});

export const gitBranchDeleteInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  force: z.boolean().default(false),
});

export const gitFetchInputSchema = z.object({
  remote: z.string().trim().min(1).max(64).default('origin'),
  prune: z.boolean().default(false),
});

export const gitPullInputSchema = z.object({
  remote: z.string().trim().min(1).max(64).default('origin'),
  branch: z.string().trim().min(1).max(128).optional(),
  strategy: z.enum(['ff-only', 'merge', 'rebase']).default('ff-only'),
});

export const gitPushInputSchema = z.object({
  remote: z.string().trim().min(1).max(64).default('origin'),
  branch: z.string().trim().min(1).max(128).optional(),
  setUpstream: z.boolean().default(false),
});

export const gitMergeInputSchema = z.object({
  source: z.string().trim().min(1).max(128),
  noFf: z.boolean().default(false),
  squash: z.boolean().default(false),
});

export const gitRebaseInputSchema = z.object({
  onto: z.string().trim().min(1).max(128),
});

export const gitCherryPickInputSchema = z.object({
  commit: z.string().trim().min(1).max(128),
  noCommit: z.boolean().default(false),
});

export const gitStashCreateInputSchema = z.object({
  message: z.string().trim().max(256).optional(),
  includeUntracked: z.boolean().default(false),
  paths: z.array(z.string().trim().min(1).max(1024)).max(100).optional(),
});

export const gitStashRefInputSchema = z.object({
  ref: z.string().trim().min(8).max(32).default('stash@{0}'),
});

export const gitConflictResolveInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  mode: z.enum(['ours', 'theirs', 'content']),
  content: z.string().max(1_000_000).optional(),
});

export const gitConflictMarkResolvedInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
});

export const gitMergeContinueInputSchema = z.object({
  message: z.string().min(1).max(10_000).optional(),
});

export const gitRestoreFileInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(100),
  source: z.enum(['index', 'HEAD', 'revision']).default('index'),
  revision: z.string().trim().min(1).max(128).optional(),
  staged: z.boolean().default(false),
});

export const gitRevertCommitInputSchema = z.object({
  commit: z.string().trim().min(1).max(128),
  noCommit: z.boolean().default(false),
});

export const gitResetInputSchema = z.object({
  mode: z.enum(['soft', 'mixed', 'hard']),
  target: z.string().trim().min(1).max(128).default('HEAD'),
});

export const gitCleanInputSchema = z.object({
  includeDirectories: z.boolean().default(false),
  paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(200),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
});

export const gitActionOutputSchema = z.object({
  action: z.string(),
  summary: z.string(),
  output: z.string(),
  truncated: z.boolean(),
  affectedPaths: z.array(z.string()),
  branch: z.string(),
});

async function makeActionResult(
  action: string,
  summary: string,
  rawOutput: string,
  affectedPaths: string[],
  branch: string,
) {
  const bounded = truncateOutput(rawOutput);
  return {
    action,
    summary,
    output: bounded.text,
    truncated: bounded.truncated,
    affectedPaths: affectedPaths.slice(0, 200),
    branch,
  };
}

export async function stageGitPaths(ctx: GitEngineContext, input: z.infer<typeof gitStageInputSchema>) {
  if (!input.all && (!input.paths || input.paths.length === 0)) {
    throw new Error('Provide explicit paths to stage or set all=true.');
  }
  const repo = await getGitRepoContext(ctx.workspace);
  const validated: Array<{ localPath: string; repoPath: string }> = [];
  if (input.all) {
    // Enumerate first so sensitive and symlinked paths never enter a broad add.
    const listed = await runGit(repo.root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', repo.pathspec]);
    const candidates = [...new Set(listed.stdout.split('\0').filter(Boolean))];
    for (const candidate of candidates) {
      const localPath = repo.prefix ? (candidate.startsWith(`${repo.prefix}/`) ? candidate.slice(repo.prefix.length + 1) : '') : candidate;
      if (!localPath) continue;
      try {
        validated.push(await validateWorkspaceGitPath(ctx.workspace, repo, localPath, { mustExist: false }));
      } catch {
        // Omit sensitive paths, symlinks, and anything outside the workspace.
      }
    }
  } else if (input.paths) {
    for (const p of input.paths) {
      validated.push(await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false }));
    }
  }
  const localPaths = validated.map((v) => v.localPath);
  if (input.all && localPaths.length === 0) {
    return makeActionResult('git_stage', 'No eligible non-sensitive workspace changes to stage.', '', [], await getCurrentBranchName(repo));
  }
  const fingerprint = approvalFingerprint({ action: 'git_stage', all: input.all, paths: localPaths });
  const grant = await ctx.approval.request(
    {
      action: 'git_stage',
      summary: input.all
        ? `Stage ${validated.length} eligible non-sensitive workspace path(s).`
        : `Stage ${validated.length} path(s).`,
      paths: localPaths,
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  // Re-resolve every path after the approval wait to close symlink/path swaps.
  const approvedPaths: Array<{ localPath: string; repoPath: string }> = [];
  for (const item of validated) {
    const current = await validateWorkspaceGitPath(ctx.workspace, repo, item.localPath, { mustExist: false });
    if (current.repoPath !== item.repoPath) throw new Error('A staged path changed while awaiting approval. Nothing was staged.');
    approvedPaths.push(current);
  }

  const args = ['add', '--', ...approvedPaths.map((v) => v.repoPath)];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_stage', `Staged ${localPaths.join(', ')}.`, res.stdout || res.stderr, localPaths, branch);
}

export async function unstageGitPaths(ctx: GitEngineContext, input: z.infer<typeof gitUnstageInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  const validated: Array<{ localPath: string; repoPath: string }> = [];
  for (const p of input.paths) {
    validated.push(await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false }));
  }
  const localPaths = validated.map((v) => v.localPath);
  const fingerprint = approvalFingerprint({ action: 'git_unstage', paths: localPaths });
  const grant = await ctx.approval.request(
    {
      action: 'git_unstage',
      summary: `Unstage ${validated.length} path(s) without discarding working-tree changes.`,
      paths: localPaths,
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['restore', '--staged', '--', ...validated.map((v) => v.repoPath)]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_unstage', `Unstaged ${localPaths.length} path(s).`, res.stdout || res.stderr, localPaths, branch);
}

export async function createGitCommit(ctx: GitEngineContext, input: z.infer<typeof gitCommitInputSchema>) {
  const message = validateCommitMessage(input.message);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_commit', message, allowEmpty: input.allowEmpty });
  const grant = await ctx.approval.request(
    {
      action: 'git_commit',
      summary: `Create a Git commit: "${message.split(/\r?\n/)[0]?.slice(0, 100) ?? ''}"`,
      paths: [],
      undoable: false,
      warning: 'Creates a new commit on the current branch.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = ['commit', '-m', message, ...(input.allowEmpty ? ['--allow-empty'] : [])];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_commit', 'Created commit.', `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function createGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitBranchCreateInputSchema>) {
  const name = validateBranchName(input.name);
  const startPoint = input.startPoint ? validateRevision(input.startPoint) : null;
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_branch_create', name, startPoint, switchTo: input.switchTo });
  const grant = await ctx.approval.request(
    {
      action: 'git_branch_create',
      summary: `Create branch "${name}"${startPoint ? ` from ${startPoint}` : ''}${input.switchTo ? ' and switch to it' : ''}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = input.switchTo
    ? ['switch', '-c', name, ...(startPoint ? [startPoint] : [])]
    : ['branch', name, ...(startPoint ? [startPoint] : [])];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_branch_create', `Created branch ${name}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function switchGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitBranchSwitchInputSchema>) {
  const name = validateBranchName(input.name);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_branch_switch', name });
  const grant = await ctx.approval.request(
    {
      action: 'git_branch_switch',
      summary: `Switch to existing local branch "${name}".`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['switch', name]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_branch_switch', `Switched to branch ${name}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function deleteGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitBranchDeleteInputSchema>) {
  const name = validateBranchName(input.name);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const current = await getCurrentBranchName(repo);
  if (current === name) {
    throw new Error(`Cannot delete the currently checked-out branch "${name}".`);
  }

  const fingerprint = approvalFingerprint({ action: 'git_branch_delete', name, force: input.force });
  const grant = await ctx.approval.request(
    {
      action: 'git_branch_delete',
      summary: `${input.force ? 'Force-delete' : 'Delete'} local branch "${name}".`,
      paths: [],
      undoable: false,
      ...(input.force ? { warning: 'Force deletion removes the branch even if it has unmerged commits.' } : {}),
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['branch', input.force ? '-D' : '-d', name]);
  return makeActionResult('git_branch_delete', `Deleted branch ${name}.`, `${res.stdout}\n${res.stderr}`.trim(), [], current);
}

export async function fetchGitRemote(ctx: GitEngineContext, input: z.infer<typeof gitFetchInputSchema>) {
  const remote = validateRemoteName(input.remote);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fetchUrls = await getRemoteUrls(repo.root, remote, 'fetch');
  const fingerprint = approvalFingerprint({ action: 'git_fetch', remote, fetchUrls, prune: input.prune });
  const grant = await ctx.approval.request(
    {
      action: 'git_fetch',
      summary: `Fetch from ${fetchUrls.map(redactRemoteUrl).join(', ')} (remote "${remote}")${input.prune ? ' with --prune' : ''}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  const confirmedUrls = await getRemoteUrls(repo.root, remote, 'fetch');
  if (confirmedUrls.length !== fetchUrls.length || confirmedUrls.some((url, index) => url !== fetchUrls[index])) {
    throw new Error('Fetch destination changed while awaiting approval. No fetch was performed.');
  }
  grant.consume(fingerprint);

  const args = ['fetch', ...(input.prune ? ['--prune'] : []), remote];
  const res = await runGit(repo.root, args, { timeoutMs: 30_000 });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_fetch', `Fetched from ${remote}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function pullGitRemote(ctx: GitEngineContext, input: z.infer<typeof gitPullInputSchema>) {
  const remote = validateRemoteName(input.remote);
  const branchArg = input.branch ? validateBranchName(input.branch) : null;
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fetchUrls = await getRemoteUrls(repo.root, remote, 'fetch');
  const fingerprint = approvalFingerprint({ action: 'git_pull', remote, fetchUrls, branch: branchArg, strategy: input.strategy });
  const grant = await ctx.approval.request(
    {
      action: 'git_pull',
      summary: `Pull from ${fetchUrls.map(redactRemoteUrl).join(', ')} (remote "${remote}")${branchArg ? ` branch "${branchArg}"` : ''} using ${input.strategy}.`,
      paths: [],
      undoable: false,
      warning: 'Modifies the current branch and working tree from the remote.',
    },
    fingerprint,
  );
  const confirmedUrls = await getRemoteUrls(repo.root, remote, 'fetch');
  if (confirmedUrls.length !== fetchUrls.length || confirmedUrls.some((url, index) => url !== fetchUrls[index])) {
    throw new Error('Pull destination changed while awaiting approval. No pull was performed.');
  }
  grant.consume(fingerprint);

  const strategyFlag = input.strategy === 'ff-only' ? '--ff-only' : input.strategy === 'rebase' ? '--rebase' : '--no-rebase';
  const args = ['pull', strategyFlag, remote, ...(branchArg ? [branchArg] : [])];
  const res = await runGit(repo.root, args, { timeoutMs: 30_000 });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_pull', `Pulled from ${remote}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function pushGitRemote(ctx: GitEngineContext, input: z.infer<typeof gitPushInputSchema>) {
  const remote = validateRemoteName(input.remote);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const pushUrls = await getRemoteUrls(repo.root, remote, 'push');
  const branchArg = input.branch ? validateBranchName(input.branch) : await getCurrentBranchName(repo);
  if (branchArg === 'HEAD' || branchArg === 'unborn') {
    throw new Error('Cannot push from a detached HEAD or unborn branch without specifying a branch name.');
  }

  const fingerprint = approvalFingerprint({
    action: 'git_push',
    remote,
    pushUrls,
    branch: branchArg,
    setUpstream: input.setUpstream,
  });
  const grant = await ctx.approval.request(
    {
      action: 'git_push',
      summary: `Push branch "${branchArg}" to ${pushUrls.map(redactRemoteUrl).join(', ')} (remote "${remote}")${input.setUpstream ? ' and set upstream' : ''}.`,
      paths: [],
      undoable: false,
      warning: 'Remote mutation: publishes local commits to the destination remote.',
    },
    fingerprint,
  );
  const confirmedPushUrls = await getRemoteUrls(repo.root, remote, 'push');
  if (confirmedPushUrls.length !== pushUrls.length || confirmedPushUrls.some((url, index) => url !== pushUrls[index])) {
    throw new Error('Push destination changed while awaiting approval. No push was performed.');
  }
  grant.consume(fingerprint);

  const args = ['push', ...(input.setUpstream ? ['--set-upstream'] : []), remote, branchArg];
  const res = await runGit(repo.root, args, { timeoutMs: 30_000 });
  return makeActionResult('git_push', `Pushed ${branchArg} to ${remote}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branchArg);
}

export async function mergeGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitMergeInputSchema>) {
  const source = validateRevision(input.source);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_merge', source, noFf: input.noFf, squash: input.squash });
  const grant = await ctx.approval.request(
    {
      action: 'git_merge',
      summary: `Merge "${source}" into the current branch${input.squash ? ' (squash)' : input.noFf ? ' (no-ff)' : ''}.`,
      paths: [],
      undoable: false,
      warning: 'History/working-tree mutation. Conflicts may require manual resolution.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = ['merge', ...(input.squash ? ['--squash'] : []), ...(input.noFf ? ['--no-ff'] : []), source];
  const res = await runGit(repo.root, args, { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  const combined = redactGitOutput(`${res.stdout}\n${res.stderr}`.trim());
  const summary = res.exitCode === 0
    ? `Merged ${source} into ${branch}.`
    : `Merge of ${source} stopped with exit code ${res.exitCode} (likely conflicts). Use git_conflict_status to inspect.`;
  return makeActionResult('git_merge', summary, combined, [], branch);
}

export async function rebaseGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitRebaseInputSchema>) {
  const onto = validateRevision(input.onto);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_rebase', onto });
  const grant = await ctx.approval.request(
    {
      action: 'git_rebase',
      summary: `Rebase current branch onto "${onto}".`,
      paths: [],
      undoable: false,
      warning: 'Rewrites commit history on the current branch.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['rebase', onto], { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  const combined = redactGitOutput(`${res.stdout}\n${res.stderr}`.trim());
  const summary = res.exitCode === 0
    ? `Rebased ${branch} onto ${onto}.`
    : `Rebase stopped with exit code ${res.exitCode}. Resolve conflicts and use git_rebase_continue or git_rebase_abort.`;
  return makeActionResult('git_rebase', summary, combined, [], branch);
}

export async function continueGitRebase(ctx: GitEngineContext) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.rebaseInProgress) {
    throw new Error('No rebase is currently in progress.');
  }
  const unmerged = await getUnmergedPaths(repo);
  if (unmerged.length > 0) {
    throw new Error(`Resolve unmerged paths before continuing rebase: ${unmerged.map((u) => u.path).join(', ')}`);
  }

  const fingerprint = approvalFingerprint({ action: 'git_rebase_continue' });
  const grant = await ctx.approval.request(
    { action: 'git_rebase_continue', summary: 'Continue the paused rebase.', paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['-c', 'core.editor=true', 'rebase', '--continue'], { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_rebase_continue', `Rebase continue exited with ${res.exitCode}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function abortGitRebase(ctx: GitEngineContext) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.rebaseInProgress) {
    throw new Error('No rebase is currently in progress.');
  }
  const fingerprint = approvalFingerprint({ action: 'git_rebase_abort' });
  const grant = await ctx.approval.request(
    { action: 'git_rebase_abort', summary: 'Abort the in-progress rebase and restore original branch state.', paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['rebase', '--abort']);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_rebase_abort', 'Aborted rebase.', `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function cherryPickGitCommit(ctx: GitEngineContext, input: z.infer<typeof gitCherryPickInputSchema>) {
  const commit = validateRevision(input.commit);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_cherry_pick', commit, noCommit: input.noCommit });
  const grant = await ctx.approval.request(
    {
      action: 'git_cherry_pick',
      summary: `Cherry-pick commit "${commit}" onto current branch${input.noCommit ? ' without committing' : ''}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = ['cherry-pick', ...(input.noCommit ? ['--no-commit'] : []), commit];
  const res = await runGit(repo.root, args, { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult(
    'git_cherry_pick',
    res.exitCode === 0 ? `Cherry-picked ${commit}.` : `Cherry-pick paused with exit code ${res.exitCode}.`,
    `${res.stdout}\n${res.stderr}`.trim(),
    [],
    branch,
  );
}

export async function abortGitCherryPick(ctx: GitEngineContext) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.cherryPickInProgress) {
    throw new Error('No cherry-pick is currently in progress.');
  }
  const fingerprint = approvalFingerprint({ action: 'git_cherry_pick_abort' });
  const grant = await ctx.approval.request(
    { action: 'git_cherry_pick_abort', summary: 'Abort the in-progress cherry-pick.', paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['cherry-pick', '--abort']);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_cherry_pick_abort', 'Aborted cherry-pick.', `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function createGitStash(ctx: GitEngineContext, input: z.infer<typeof gitStashCreateInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const validated: Array<{ localPath: string; repoPath: string }> = [];
  if (input.paths && input.paths.length > 0) {
    for (const p of input.paths) {
      validated.push(await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false }));
    }
  }
  const localPaths = validated.map((v) => v.localPath);
  const fingerprint = approvalFingerprint({
    action: 'git_stash_create',
    message: input.message ?? null,
    includeUntracked: input.includeUntracked,
    paths: localPaths,
  });
  const grant = await ctx.approval.request(
    {
      action: 'git_stash_create',
      summary: `Save working-tree changes to a new stash${input.message ? `: "${input.message}"` : ''}.`,
      paths: localPaths,
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = [
    'stash', 'push',
    ...(input.includeUntracked ? ['--include-untracked'] : []),
    ...(input.message ? ['-m', input.message] : []),
    ...(validated.length > 0 ? ['--', ...validated.map((v) => v.repoPath)] : []),
  ];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_stash_create', 'Created stash.', `${res.stdout}\n${res.stderr}`.trim(), localPaths, branch);
}

export async function applyGitStash(ctx: GitEngineContext, input: z.infer<typeof gitStashRefInputSchema>) {
  const ref = validateStashRef(input.ref);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_stash_apply', ref });
  const grant = await ctx.approval.request(
    { action: 'git_stash_apply', summary: `Apply ${ref} without deleting it.`, paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['stash', 'apply', ref], { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult(
    'git_stash_apply',
    res.exitCode === 0 ? `Applied ${ref}.` : `Applying ${ref} stopped with exit code ${res.exitCode}.`,
    `${res.stdout}\n${res.stderr}`.trim(),
    [],
    branch,
  );
}

export async function popGitStash(ctx: GitEngineContext, input: z.infer<typeof gitStashRefInputSchema>) {
  const ref = validateStashRef(input.ref);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_stash_pop', ref });
  const grant = await ctx.approval.request(
    {
      action: 'git_stash_pop',
      summary: `Apply and remove ${ref}.`,
      paths: [],
      undoable: false,
      warning: 'Removes the stash entry if application succeeds.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['stash', 'pop', ref], { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult(
    'git_stash_pop',
    res.exitCode === 0 ? `Popped ${ref}.` : `Popping ${ref} stopped with exit code ${res.exitCode}.`,
    `${res.stdout}\n${res.stderr}`.trim(),
    [],
    branch,
  );
}

export async function dropGitStash(ctx: GitEngineContext, input: z.infer<typeof gitStashRefInputSchema>) {
  const ref = validateStashRef(input.ref);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_stash_drop', ref });
  const grant = await ctx.approval.request(
    {
      action: 'git_stash_drop',
      summary: `Delete stash entry ${ref}.`,
      paths: [],
      undoable: false,
      warning: 'Permanently drops the selected stash entry from the stash list.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['stash', 'drop', ref]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_stash_drop', `Dropped ${ref}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function resolveGitConflict(ctx: GitEngineContext, input: z.infer<typeof gitConflictResolveInputSchema>) {
  if (input.mode === 'content' && input.content === undefined) {
    throw new Error('Explicit content is required when mode is "content".');
  }
  const repo = await getGitRepoContext(ctx.workspace);
  const target = await validateWorkspaceGitPath(ctx.workspace, repo, input.path, { mustExist: false });
  const fingerprint = approvalFingerprint({
    action: 'git_conflict_resolve',
    path: target.localPath,
    mode: input.mode,
    contentHash: input.mode === 'content' ? approvalFingerprint(input.content) : null,
  });
  const grant = await ctx.approval.request(
    {
      action: 'git_conflict_resolve',
      summary: `Resolve conflict in "${target.localPath}" using mode "${input.mode}".`,
      paths: [target.localPath],
      undoable: false,
    },
    fingerprint,
  );
  await revalidateApprovedGitPaths(ctx, repo.root, [{ inputPath: input.path, ...target }]);
  grant.consume(fingerprint);

  if (input.mode === 'ours' || input.mode === 'theirs') {
    await runGit(repo.root, ['checkout', `--${input.mode}`, '--', target.repoPath]);
    await runGit(repo.root, ['add', '--', target.repoPath]);
  } else {
    // Conflict files must already exist. Open the final component without
    // following symlinks, then verify the opened inode before truncating it.
    // This closes the validation-to-write symlink replacement window.
    const resolved = await resolveWorkspacePath(ctx.workspace, target.localPath, { operation: 'write', mustExist: true });
    const handle = await open(resolved, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const [openedInfo, pathInfo, canonicalPath] = await Promise.all([
        handle.stat(),
        lstat(resolved),
        realpath(resolved),
      ]);
      if (!openedInfo.isFile() || pathInfo.isSymbolicLink() || !pathInfo.isFile()
        || openedInfo.dev !== pathInfo.dev || openedInfo.ino !== pathInfo.ino
        || openedInfo.nlink > 1 || canonicalPath !== resolved) {
        throw new Error('The conflict file changed during validation. Nothing was written; review the path and try again.');
      }
      await handle.truncate(0);
      await handle.writeFile(input.content ?? '', 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await runGit(repo.root, ['add', '--', target.repoPath]);
  }
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_conflict_resolve', `Resolved conflict in ${target.localPath}.`, '', [target.localPath], branch);
}

export async function markGitConflictResolved(ctx: GitEngineContext, input: z.infer<typeof gitConflictMarkResolvedInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  const target = await validateWorkspaceGitPath(ctx.workspace, repo, input.path, { mustExist: true });
  const resolved = await resolveWorkspacePath(ctx.workspace, target.localPath, { operation: 'read', mustExist: true });
  const content = await readFile(resolved, 'utf8');
  if (/^(<{7}|={7}|>{7})(?:\s|$)/m.test(content)) {
    throw new Error(`Conflict markers remain in "${target.localPath}". Remove them before marking resolved.`);
  }

  const fingerprint = approvalFingerprint({ action: 'git_conflict_mark_resolved', path: target.localPath });
  const grant = await ctx.approval.request(
    {
      action: 'git_conflict_mark_resolved',
      summary: `Mark "${target.localPath}" resolved and stage it.`,
      paths: [target.localPath],
      undoable: false,
    },
    fingerprint,
  );
  await revalidateApprovedGitPaths(ctx, repo.root, [{ inputPath: input.path, ...target }]);
  const approvedPath = await resolveWorkspacePath(ctx.workspace, target.localPath, { operation: 'read', mustExist: true });
  const approvedContent = await readFile(approvedPath, 'utf8');
  if (/^(<{7}|={7}|>{7})(?:\s|$)/m.test(approvedContent)) {
    throw new Error(`Conflict markers appeared in "${target.localPath}" while awaiting approval. Review the file and try again.`);
  }
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['add', '--', target.repoPath]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_conflict_mark_resolved', `Marked ${target.localPath} resolved.`, res.stdout || res.stderr, [target.localPath], branch);
}

export async function continueGitMerge(ctx: GitEngineContext, input: z.infer<typeof gitMergeContinueInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.mergeInProgress) {
    throw new Error('No merge is currently in progress.');
  }
  const unmerged = await getUnmergedPaths(repo);
  if (unmerged.length > 0) {
    throw new Error(`Resolve unmerged paths before completing merge: ${unmerged.map((u) => u.path).join(', ')}`);
  }

  const message = input.message ? validateCommitMessage(input.message) : null;
  const fingerprint = approvalFingerprint({ action: 'git_merge_continue', message });
  const grant = await ctx.approval.request(
    { action: 'git_merge_continue', summary: 'Complete the in-progress merge.', paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = message ? ['commit', '-m', message] : ['merge', '--continue'];
  const res = await runGit(repo.root, message ? args : ['-c', 'core.editor=true', ...args]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_merge_continue', 'Completed merge.', `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function abortGitMerge(ctx: GitEngineContext) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.mergeInProgress) throw new Error('No merge is currently in progress.');
  const fingerprint = approvalFingerprint({ action: 'git_merge_abort' });
  const grant = await ctx.approval.request(
    { action: 'git_merge_abort', summary: 'Abort the in-progress merge and restore the pre-merge branch state.', paths: [], undoable: false, warning: 'Uncommitted conflict resolutions made during this merge will be discarded.' },
    fingerprint,
  );
  grant.consume(fingerprint);
  const res = await runGit(repo.root, ['merge', '--abort']);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_merge_abort', 'Aborted the in-progress merge.', `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function restoreGitFiles(ctx: GitEngineContext, input: z.infer<typeof gitRestoreFileInputSchema>) {
  if (input.source === 'revision' && !input.revision) {
    throw new Error('Provide a revision when source="revision".');
  }
  const repo = await getGitRepoContext(ctx.workspace);
  const validated: Array<{ localPath: string; repoPath: string }> = [];
  for (const p of input.paths) {
    validated.push(await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false }));
  }
  const localPaths = validated.map((v) => v.localPath);
  const sourceRef = input.source === 'index' ? null : input.source === 'HEAD' ? 'HEAD' : validateRevision(input.revision ?? 'HEAD');

  const fingerprint = approvalFingerprint({
    action: 'git_restore_file',
    paths: localPaths,
    source: input.source,
    sourceRef,
    staged: input.staged,
  });
  const grant = await ctx.approval.request(
    {
      action: 'git_restore_file',
      summary: `Restore ${localPaths.length} path(s) from ${sourceRef ?? 'index'}${input.staged ? ' (staged)' : ' (working tree)'}.`,
      paths: localPaths,
      undoable: false,
      warning: 'Discards current uncommitted changes in the selected path(s).',
    },
    fingerprint,
  );
  await revalidateApprovedGitPaths(ctx, repo.root, validated.map((target, index) => ({
    inputPath: input.paths[index]!,
    ...target,
  })));
  grant.consume(fingerprint);

  const args = [
    'restore',
    ...(input.staged ? ['--staged'] : []),
    ...(sourceRef ? ['--source', sourceRef] : []),
    '--',
    ...validated.map((v) => v.repoPath),
  ];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_restore_file', `Restored ${localPaths.length} path(s).`, res.stdout || res.stderr, localPaths, branch);
}

export async function revertGitCommit(ctx: GitEngineContext, input: z.infer<typeof gitRevertCommitInputSchema>) {
  const commit = validateRevision(input.commit);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_revert_commit', commit, noCommit: input.noCommit });
  const grant = await ctx.approval.request(
    {
      action: 'git_revert_commit',
      summary: `Revert commit "${commit}"${input.noCommit ? ' without committing' : ''}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = ['revert', '--no-edit', ...(input.noCommit ? ['--no-commit'] : []), commit];
  const res = await runGit(repo.root, args, { allowNonZero: true });
  const branch = await getCurrentBranchName(repo);
  return makeActionResult(
    'git_revert_commit',
    res.exitCode === 0 ? `Reverted ${commit}.` : `Revert paused with exit code ${res.exitCode}.`,
    `${res.stdout}\n${res.stderr}`.trim(),
    [],
    branch,
  );
}

export async function resetGitBranch(ctx: GitEngineContext, input: z.infer<typeof gitResetInputSchema>) {
  const target = validateRevision(input.target);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_reset', mode: input.mode, target });
  const grant = await ctx.approval.request(
    {
      action: 'git_reset',
      summary: `Reset current branch (${input.mode}) to "${target}".`,
      paths: [],
      undoable: false,
      warning: input.mode === 'hard'
        ? 'Destructive: discards uncommitted working-tree and staged changes.'
        : 'Moves HEAD and may unstage commits/changes.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['reset', `--${input.mode}`, target]);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_reset', `Reset (${input.mode}) to ${target}.`, `${res.stdout}\n${res.stderr}`.trim(), [], branch);
}

export async function cleanGitUntracked(ctx: GitEngineContext, input: z.infer<typeof gitCleanInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  const currentPreview = await previewGitClean(ctx.workspace, { includeDirectories: input.includeDirectories });
  if (currentPreview.previewHash !== input.previewHash) {
    throw new Error('Clean preview hash does not match current untracked files. Re-run git_clean_preview first.');
  }
  const allowedSet = new Set(currentPreview.paths);
  const validated: Array<{ localPath: string; repoPath: string }> = [];
  for (const p of input.paths) {
    const target = await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false });
    if (!allowedSet.has(target.localPath)) {
      throw new Error(`Path "${target.localPath}" is not in the current clean preview set.`);
    }
    validated.push(target);
  }
  const localPaths = validated.map((v) => v.localPath);
  const fingerprint = approvalFingerprint({
    action: 'git_clean',
    includeDirectories: input.includeDirectories,
    paths: localPaths,
    previewHash: input.previewHash,
  });
  const grant = await ctx.approval.request(
    {
      action: 'git_clean',
      summary: `Permanently delete ${localPaths.length} previewed untracked path(s).`,
      paths: localPaths,
      undoable: false,
      warning: 'Permanently removes untracked files. This cannot be undone.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  // The owner may take time to approve. Recompute after approval so new files
  // created while the prompt is open cannot be swept into the clean action.
  const postApprovalPreview = await previewGitClean(ctx.workspace, { includeDirectories: input.includeDirectories });
  if (postApprovalPreview.previewHash !== input.previewHash) {
    throw new Error('Untracked paths changed while awaiting approval. Nothing was cleaned; run git_clean_preview again.');
  }

  const args = ['clean', '-f', ...(input.includeDirectories ? ['-d'] : []), '--', ...validated.map((v) => v.repoPath)];
  const res = await runGit(repo.root, args);
  const branch = await getCurrentBranchName(repo);
  return makeActionResult('git_clean', `Cleaned ${localPaths.length} untracked path(s).`, `${res.stdout}\n${res.stderr}`.trim(), localPaths, branch);
}
