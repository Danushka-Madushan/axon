import { z } from 'zod';
import { approvalFingerprint } from '../core/approval.js';
import type { Workspace } from '../core/workspace.js';
import {
  assertNoCompetingOperation,
  assertWorkspaceIsRepositoryRoot,
  getCurrentBranchName,
  getGitRepoContext,
  getOperationState,
  redactRemoteUrl,
  runGit,
  truncateOutput,
  validateBranchName,
  validateRemoteName,
  validateRevision,
  validateWorkspaceGitPath,
  type GitEngineContext,
} from './git-common.js';
import { listGitRemotes } from './git-inspect.js';
import { getGitLog, getGitStatus } from './git.js';

async function revalidateApprovedPath(
  workspace: Workspace,
  inputPath: string,
  expected: { localPath: string; repoPath: string },
  expectedRepoRoot: string,
): Promise<void> {
  const currentRepo = await getGitRepoContext(workspace);
  if (currentRepo.root !== expectedRepoRoot) {
    throw new Error('Git repository root changed after approval. Review and approve the operation again.');
  }
  const current = await validateWorkspaceGitPath(workspace, currentRepo, inputPath, { mustExist: false });
  if (current.localPath !== expected.localPath || current.repoPath !== expected.repoPath) {
    throw new Error('Git operation path changed after approval. Review and approve the operation again.');
  }
}

function validateTagName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.includes('..')
    || trimmed.includes('@{')
    || !/^[A-Za-z0-9._/-]{1,128}$/.test(trimmed)
  ) {
    throw new Error('Invalid tag name. Use letters, numbers, ".", "_", "-", or "/".');
  }
  return trimmed;
}

async function getSubmoduleDestinations(repoRoot: string, paths: readonly string[]): Promise<string[]> {
  const result = await runGit(repoRoot, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$'], { allowNonZero: true });
  const entries = new Map<string, { path?: string; url?: string }>();
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = /^(.+)\.(path|url)\s+(.+)$/.exec(line);
    if (!match) continue;
    const section = match[1]!;
    const kind = match[2] as 'path' | 'url';
    const entry = entries.get(section) ?? {};
    entry[kind] = match[3]!;
    entries.set(section, entry);
  }
  // An initialized submodule can have a local URL override in .git/config.
  // That effective URL takes precedence over the committed .gitmodules value.
  const localUrls = await runGit(repoRoot, ['config', '--local', '--get-regexp', '^submodule\\..*\\.url$'], { allowNonZero: true });
  for (const line of localUrls.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = /^(.+)\.url\s+(.+)$/.exec(line);
    if (!match) continue;
    const entry = entries.get(match[1]!) ?? {};
    entry.url = match[2]!;
    entries.set(match[1]!, entry);
  }
  return paths.map((path) => {
    const entry = [...entries.values()].find((candidate) => candidate.path === path);
    return `${path} => ${entry?.url ?? '[URL not configured]'}`;
  });
}

// Input schemas
export const gitTagListInputSchema = z.object({
  pattern: z.string().trim().max(128).optional(),
});

export const gitTagCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  target: z.string().trim().min(1).max(128).default('HEAD'),
  message: z.string().trim().max(2_000).optional(),
});

export const gitTagDeleteInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
});

export const gitTagPushInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  remote: z.string().trim().min(1).max(64).default('origin'),
});

export const gitWorktreeCreateInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  revision: z.string().trim().min(1).max(128).default('HEAD'),
  newBranch: z.string().trim().min(1).max(128).optional(),
});

export const gitWorktreeRemoveInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  force: z.boolean().default(false),
});

export const gitSubmoduleUpdateInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(50),
  init: z.boolean().default(true),
});

export const gitBisectStartInputSchema = z.object({
  bad: z.string().trim().min(1).max(128).default('HEAD'),
  good: z.string().trim().min(1).max(128),
});

export const gitBisectStepInputSchema = z.object({
  result: z.enum(['good', 'bad', 'skip']),
});

// Output schemas
export const gitTagListOutputSchema = z.object({
  tags: z.array(z.object({
    name: z.string(),
    hash: z.string(),
    date: z.string(),
    subject: z.string(),
  })),
  truncated: z.boolean(),
});

export const gitWorktreeListOutputSchema = z.object({
  worktrees: z.array(z.object({
    path: z.string(),
    head: z.string(),
    branch: z.string(),
    bare: z.boolean(),
  })),
});

export const gitSubmoduleStatusOutputSchema = z.object({
  submodules: z.array(z.object({
    state: z.string(),
    hash: z.string(),
    path: z.string(),
    describe: z.string(),
  })),
});

export const gitRepoCheckOutputSchema = z.object({
  ok: z.boolean(),
  findings: z.array(z.string()),
  truncated: z.boolean(),
});

export const gitRepoSummaryOutputSchema = z.object({
  branch: z.string(),
  clean: z.boolean(),
  changedCount: z.number().int().nonnegative(),
  remoteCount: z.number().int().nonnegative(),
  remotes: z.array(z.object({ name: z.string(), fetchUrl: z.string() })),
  tagCount: z.number().int().nonnegative(),
  activeOperations: z.array(z.string()),
  recentCommits: z.array(z.object({
    hash: z.string(),
    date: z.string(),
    author: z.string(),
    subject: z.string(),
  })),
});

export const gitAdvancedActionOutputSchema = z.object({
  action: z.string(),
  summary: z.string(),
  output: z.string(),
  truncated: z.boolean(),
});

function makeAdvancedResult(action: string, summary: string, rawOutput: string) {
  const bounded = truncateOutput(rawOutput);
  return { action, summary, output: bounded.text, truncated: bounded.truncated };
}

export async function listGitTags(workspace: Workspace, input: { pattern?: string | undefined } = {}) {
  const repo = await getGitRepoContext(workspace);
  const args = [
    'tag', '--list', '--sort=-creatordate',
    '--format=%(refname:short)%09%(objectname:short)%09%(creatordate:iso-strict)%09%(contents:subject)',
  ];
  if (input.pattern) {
    if (input.pattern.startsWith('-') || input.pattern.includes('\0')) {
      throw new Error('Invalid tag filter pattern.');
    }
    args.push('--', input.pattern);
  }
  const res = await runGit(repo.root, args);
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const tags = lines.slice(0, 100).map((line) => {
    const [name = '', hash = '', date = '', ...subjectParts] = line.split('\t');
    return { name, hash, date, subject: subjectParts.join('\t') };
  });
  return { tags, truncated: lines.length > 100 };
}

export async function createGitTag(ctx: GitEngineContext, input: z.infer<typeof gitTagCreateInputSchema>) {
  const name = validateTagName(input.name);
  const target = validateRevision(input.target);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_tag_create', name, target, message: input.message ?? null });
  const grant = await ctx.approval.request(
    {
      action: 'git_tag_create',
      summary: `Create ${input.message ? 'annotated' : 'lightweight'} tag "${name}" at ${target}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const args = input.message
    ? ['tag', '-a', name, target, '-m', input.message]
    : ['tag', name, target];
  const res = await runGit(repo.root, args);
  return makeAdvancedResult('git_tag_create', `Created tag ${name} at ${target}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function deleteGitTag(ctx: GitEngineContext, input: z.infer<typeof gitTagDeleteInputSchema>) {
  const name = validateTagName(input.name);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const fingerprint = approvalFingerprint({ action: 'git_tag_delete', name });
  const grant = await ctx.approval.request(
    {
      action: 'git_tag_delete',
      summary: `Delete local tag "${name}".`,
      paths: [],
      undoable: false,
      warning: 'Removes the local tag reference.',
    },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['tag', '-d', name]);
  return makeAdvancedResult('git_tag_delete', `Deleted local tag ${name}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function pushGitTag(ctx: GitEngineContext, input: z.infer<typeof gitTagPushInputSchema>) {
  const name = validateTagName(input.name);
  const remote = validateRemoteName(input.remote);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const pushUrls = (await runGit(repo.root, ['remote', 'get-url', '--push', '--all', remote])).stdout.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
  if (pushUrls.length === 0) throw new Error(`Remote "${remote}" has no push destination.`);
  const fingerprint = approvalFingerprint({ action: 'git_tag_push', name, remote, pushUrls });
  const grant = await ctx.approval.request(
    {
      action: 'git_tag_push',
      summary: `Push tag "${name}" to ${pushUrls.map(redactRemoteUrl).join(', ')} (remote "${remote}").`,
      paths: [],
      undoable: false,
      warning: 'Remote mutation: publishes the selected tag to the destinations shown above.',
    },
    fingerprint,
  );
  const confirmedUrls = (await runGit(repo.root, ['remote', 'get-url', '--push', '--all', remote])).stdout.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
  if (confirmedUrls.length !== pushUrls.length || confirmedUrls.some((url, index) => url !== pushUrls[index])) {
    throw new Error('Tag push destination changed while awaiting approval. No push was performed.');
  }
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['push', remote, `refs/tags/${name}`], { timeoutMs: 30_000 });
  return makeAdvancedResult('git_tag_push', `Pushed tag ${name} to ${remote}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function listGitWorktrees(workspace: Workspace) {
  const repo = await getGitRepoContext(workspace);
  const res = await runGit(repo.root, ['worktree', 'list', '--porcelain']);
  const worktrees: Array<{ path: string; head: string; branch: string; bare: boolean }> = [];
  let current = { path: '', head: '', branch: 'detached', bare: false };

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.path) worktrees.push(current);
      current = { path: '', head: '', branch: 'detached', bare: false };
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length);
    else if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).slice(0, 12);
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (line === 'bare') current.bare = true;
  }
  if (current.path) worktrees.push(current);
  return { worktrees };
}

export async function createGitWorktree(ctx: GitEngineContext, input: z.infer<typeof gitWorktreeCreateInputSchema>) {
  const revision = validateRevision(input.revision);
  const newBranch = input.newBranch ? validateBranchName(input.newBranch) : null;
  const repo = await getGitRepoContext(ctx.workspace);
  const target = await validateWorkspaceGitPath(ctx.workspace, repo, input.path, { mustExist: false });

  const fingerprint = approvalFingerprint({ action: 'git_worktree_create', path: target.localPath, revision, newBranch });
  const grant = await ctx.approval.request(
    {
      action: 'git_worktree_create',
      summary: `Create linked worktree at "${target.localPath}" for ${newBranch ?? revision}.`,
      paths: [target.localPath],
      undoable: false,
    },
    fingerprint,
  );
  await revalidateApprovedPath(ctx.workspace, input.path, target, repo.root);
  grant.consume(fingerprint);

  const args = ['worktree', 'add', ...(newBranch ? ['-b', newBranch] : []), target.repoPath, revision];
  const res = await runGit(repo.root, args);
  return makeAdvancedResult('git_worktree_create', `Created worktree at ${target.localPath}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function removeGitWorktree(ctx: GitEngineContext, input: z.infer<typeof gitWorktreeRemoveInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  const target = await validateWorkspaceGitPath(ctx.workspace, repo, input.path, { mustExist: false });
  const fingerprint = approvalFingerprint({ action: 'git_worktree_remove', path: target.localPath, force: input.force });
  const grant = await ctx.approval.request(
    {
      action: 'git_worktree_remove',
      summary: `${input.force ? 'Force-remove' : 'Remove'} worktree "${target.localPath}".`,
      paths: [target.localPath],
      undoable: false,
      ...(input.force ? { warning: 'Force removal discards uncommitted changes in the worktree.' } : {}),
    },
    fingerprint,
  );
  await revalidateApprovedPath(ctx.workspace, input.path, target, repo.root);
  grant.consume(fingerprint);

  const args = ['worktree', 'remove', ...(input.force ? ['--force'] : []), target.repoPath];
  const res = await runGit(repo.root, args);
  return makeAdvancedResult('git_worktree_remove', `Removed worktree ${target.localPath}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function getGitSubmoduleStatus(workspace: Workspace) {
  const repo = await getGitRepoContext(workspace);
  const res = await runGit(repo.root, ['submodule', 'status']);
  const submodules = res.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const state = line[0] ?? ' ';
    const status = line.slice(1).trim();
    const match = /^([0-9a-f]{40,64})\s+(.+)$/i.exec(status);
    const hash = match?.[1] ?? '';
    const remainder = match?.[2] ?? status;
    const descriptionStart = remainder.lastIndexOf(' (');
    const hasDescription = descriptionStart >= 0 && remainder.endsWith(')');
    return {
      state: state === ' ' ? 'clean' : state === '-' ? 'uninitialized' : state === '+' ? 'modified' : 'conflict',
      hash,
      path: hasDescription ? remainder.slice(0, descriptionStart) : remainder,
      describe: hasDescription ? remainder.slice(descriptionStart + 2, -1) : '',
    };
  });
  return { submodules };
}

export async function updateGitSubmodules(ctx: GitEngineContext, input: z.infer<typeof gitSubmoduleUpdateInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  const validated: string[] = [];
  const localPaths: string[] = [];
  for (const p of input.paths) {
    const target = await validateWorkspaceGitPath(ctx.workspace, repo, p, { mustExist: false });
    validated.push(target.repoPath);
    localPaths.push(target.localPath);
  }
  const destinations = await getSubmoduleDestinations(repo.root, validated);
  const fingerprint = approvalFingerprint({ action: 'git_submodule_update', paths: localPaths, destinations, init: input.init });
  const grant = await ctx.approval.request(
    {
      action: 'git_submodule_update',
      summary: `Update ${localPaths.length} submodule(s)${input.init ? ' (with --init)' : ''}: ${destinations.map((item) => redactRemoteUrl(item)).join('; ')}.`,
      paths: localPaths,
      undoable: false,
      warning: 'Fetches if needed and checks out the repository-pinned submodule commits from the destinations shown above.',
    },
    fingerprint,
  );
  const currentRepo = await getGitRepoContext(ctx.workspace);
  if (currentRepo.root !== repo.root) {
    throw new Error('Git repository root changed after approval. Review and approve the operation again.');
  }
  const currentPaths: string[] = [];
  for (const path of input.paths) {
    const current = await validateWorkspaceGitPath(ctx.workspace, currentRepo, path, { mustExist: false });
    currentPaths.push(current.localPath);
  }
  if (currentPaths.length !== localPaths.length || currentPaths.some((path, index) => path !== localPaths[index])) {
    throw new Error('Submodule paths changed after approval. Review and approve the operation again.');
  }
  const confirmedDestinations = await getSubmoduleDestinations(repo.root, validated);
  if (confirmedDestinations.length !== destinations.length || confirmedDestinations.some((destination, index) => destination !== destinations[index])) {
    throw new Error('Submodule destinations changed while awaiting approval. No update was performed.');
  }
  grant.consume(fingerprint);

  const args = ['submodule', 'update', '--checkout', ...(input.init ? ['--init'] : []), '--', ...validated];
  const res = await runGit(repo.root, args, { timeoutMs: 30_000 });
  return makeAdvancedResult('git_submodule_update', `Updated ${localPaths.length} submodule(s).`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function startGitBisect(ctx: GitEngineContext, input: z.infer<typeof gitBisectStartInputSchema>) {
  const bad = validateRevision(input.bad);
  const good = validateRevision(input.good);
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  assertNoCompetingOperation(state);

  const fingerprint = approvalFingerprint({ action: 'git_bisect_start', bad, good });
  const grant = await ctx.approval.request(
    { action: 'git_bisect_start', summary: `Start git bisect (bad=${bad}, good=${good}).`, paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['bisect', 'start', bad, good]);
  return makeAdvancedResult('git_bisect_start', `Started bisect (bad=${bad}, good=${good}).`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function stepGitBisect(ctx: GitEngineContext, input: z.infer<typeof gitBisectStepInputSchema>) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.bisectInProgress) {
    throw new Error('No bisect session is currently in progress.');
  }
  const fingerprint = approvalFingerprint({ action: 'git_bisect_step', result: input.result });
  const grant = await ctx.approval.request(
    { action: 'git_bisect_step', summary: `Mark current bisect commit as "${input.result}".`, paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['bisect', input.result]);
  return makeAdvancedResult('git_bisect_step', `Marked current commit ${input.result}.`, `${res.stdout}\n${res.stderr}`.trim());
}

export async function finishGitBisect(ctx: GitEngineContext) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const state = await getOperationState(repo);
  if (!state.bisectInProgress) {
    throw new Error('No bisect session is currently in progress.');
  }
  const fingerprint = approvalFingerprint({ action: 'git_bisect_finish' });
  const grant = await ctx.approval.request(
    { action: 'git_bisect_finish', summary: 'End bisect session and restore original HEAD.', paths: [], undoable: false },
    fingerprint,
  );
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['bisect', 'reset']);
  return makeAdvancedResult('git_bisect_finish', 'Finished bisect and restored HEAD.', `${res.stdout}\n${res.stderr}`.trim());
}

export async function checkGitRepo(workspace: Workspace) {
  const repo = await getGitRepoContext(workspace);
  const res = await runGit(repo.root, ['fsck', '--no-progress', '--connectivity-only'], { allowNonZero: true, timeoutMs: 30_000 });
  const lines = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return {
    ok: res.exitCode === 0,
    findings: lines.slice(0, 100),
    truncated: lines.length > 100,
  };
}

export async function getGitRepoSummary(workspace: Workspace) {
  const repo = await getGitRepoContext(workspace);
  const [branch, status, remotes, tags, state, log] = await Promise.all([
    getCurrentBranchName(repo),
    getGitStatus(workspace),
    listGitRemotes(workspace),
    listGitTags(workspace),
    getOperationState(repo),
    getGitLog(workspace, 5),
  ]);
  const activeOperations = [
    state.mergeInProgress ? 'merge' : null,
    state.rebaseInProgress ? 'rebase' : null,
    state.cherryPickInProgress ? 'cherry-pick' : null,
    state.revertInProgress ? 'revert' : null,
    state.bisectInProgress ? 'bisect' : null,
  ].filter((x): x is string => x !== null);

  return {
    branch,
    clean: status.clean,
    changedCount: status.entries.length,
    remoteCount: remotes.remotes.length,
    remotes: remotes.remotes.map((r) => ({ name: r.name, fetchUrl: redactRemoteUrl(r.fetchUrl) })),
    tagCount: tags.tags.length,
    activeOperations,
    recentCommits: log.commits,
  };
}
