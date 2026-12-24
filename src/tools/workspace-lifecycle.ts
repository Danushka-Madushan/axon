import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { approvalFingerprint } from '../core/approval.js';
import type { Workspace } from '../core/workspace.js';
import { listGitTags } from './git-advanced.js';
import {
  approvePathGroups,
  getCurrentBranchName,
  getGitRepoContext,
  getOperationState,
  parseNameStatusGroups,
  runGit,
  truncateOutput,
  assertWorkspaceIsRepositoryRoot,
  validateBranchName,
  validateRemoteName,
  validateRevision,
  type GitEngineContext,
} from './git-common.js';
import { listGitStashes } from './git-inspect.js';
import { createGitBranch, fetchGitRemote, pullGitRemote } from './git-mutate.js';
import { getGitStatus } from './git.js';
import { readPackageJson } from './project-intel.js';

const CHECKPOINT_PREFIX = 'axon-checkpoint:';

// Input schemas
export const workspaceCreateFeatureBranchInputSchema = z.object({
  name: z.string().trim().min(1).max(128),
  startPoint: z.string().trim().min(1).max(128).optional(),
});

export const workspaceSyncBranchInputSchema = z.object({
  remote: z.string().trim().min(1).max(64).default('origin'),
  strategy: z.enum(['ff-only', 'merge', 'rebase']).default('ff-only'),
});

export const workspacePreparePrInputSchema = z.object({
  base: z.string().trim().min(1).max(128).default('main'),
});

export const workspaceCheckpointCreateInputSchema = z.object({
  label: z.string().trim().min(1).max(120),
  includeUntracked: z.boolean().default(true),
});

export const workspaceCheckpointRefInputSchema = z.object({
  ref: z.string().trim().regex(/^[a-f0-9]{40,64}$/i, 'Use the checkpoint commit hash returned by the checkpoint list.'),
});

// Output schemas
export const workspacePreparePrOutputSchema = z.object({
  base: z.string(),
  head: z.string(),
  commitCount: z.number().int().nonnegative(),
  commits: z.array(z.object({ hash: z.string(), subject: z.string() })),
  suggestedTitle: z.string(),
  suggestedBody: z.string(),
  note: z.string(),
});

export const workspaceCheckpointListOutputSchema = z.object({
  checkpoints: z.array(z.object({
    ref: z.string(),
    hash: z.string(),
    date: z.string(),
    label: z.string(),
  })),
});

export const workspaceCheckpointCompareOutputSchema = z.object({
  ref: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
});

export const workspaceReleaseCheckOutputSchema = z.object({
  ready: z.boolean(),
  version: z.string().nullable(),
  branch: z.string(),
  clean: z.boolean(),
  hasChangelog: z.boolean(),
  matchingTagExists: z.boolean(),
  checks: z.array(z.object({
    name: z.string(),
    passed: z.boolean(),
    detail: z.string(),
  })),
  note: z.string(),
});

export async function createWorkspaceFeatureBranch(
  ctx: GitEngineContext,
  input: z.infer<typeof workspaceCreateFeatureBranchInputSchema>,
) {
  const name = validateBranchName(input.name);
  const startPoint = input.startPoint ? validateRevision(input.startPoint) : undefined;
  return createGitBranch(ctx, {
    name,
    switchTo: true,
    ...(startPoint ? { startPoint } : {}),
  });
}

export async function syncWorkspaceBranch(
  ctx: GitEngineContext,
  input: z.infer<typeof workspaceSyncBranchInputSchema>,
) {
  const remote = validateRemoteName(input.remote);
  const repo = await getGitRepoContext(ctx.workspace);
  const branch = await getCurrentBranchName(repo);
  if (branch === 'HEAD' || branch === 'unborn') {
    throw new Error('Cannot sync a detached HEAD or unborn branch.');
  }

  await fetchGitRemote(ctx, { remote, prune: false });
  return pullGitRemote(ctx, { remote, branch, strategy: input.strategy });
}

export async function prepareWorkspacePr(
  workspace: Workspace,
  input: z.infer<typeof workspacePreparePrInputSchema>,
) {
  const base = validateRevision(input.base);
  const repo = await getGitRepoContext(workspace);
  const head = await getCurrentBranchName(repo);
  const logRes = await runGit(
    repo.root,
    ['log', `${base}..HEAD`, '--format=%H%x09%s', '--max-count=50'],
  );
  const commits = logRes.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash = '', ...subjectParts] = line.split('\t');
    return { hash: hash.slice(0, 12), subject: subjectParts.join('\t') };
  });

  const suggestedTitle = commits.length === 1
    ? (commits[0]?.subject ?? `Update ${head}`)
    : `${head} (${commits.length} commit(s))`;
  const bullets = commits.map((c) => `- ${c.subject} (\`${c.hash}\`)`).join('\n');
  const suggestedBody = `## Summary\nChanges from \`${head}\` against \`${base}\`.\n\n## Commits\n${bullets || '- (no commits ahead of base)'}\n`;

  return {
    base,
    head,
    commitCount: commits.length,
    commits,
    suggestedTitle,
    suggestedBody,
    note: 'Local preparation only. This action does not create a hosted pull request.',
  };
}

export async function createWorkspaceCheckpoint(
  ctx: GitEngineContext,
  input: z.infer<typeof workspaceCheckpointCreateInputSchema>,
) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const before = await listGitStashes(ctx.workspace);
  const previousHashes = new Set(before.stashes.map((stash) => stash.hash));
  const message = `${CHECKPOINT_PREFIX}${input.label}`;
  const fingerprint = approvalFingerprint({
    action: 'workspace_checkpoint_create',
    label: input.label,
    includeUntracked: input.includeUntracked,
  });
  const grant = await ctx.approval.request(
    {
      action: 'workspace_checkpoint_create',
      summary: `Create recoverable checkpoint "${input.label}"${input.includeUntracked ? ' (including untracked files)' : ''}.`,
      paths: [],
      undoable: false,
    },
    fingerprint,
  );
  const currentRepo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, currentRepo);
  if (currentRepo.root !== repo.root) {
    throw new Error('Git repository root changed after approval. Review and approve the operation again.');
  }
  grant.consume(fingerprint);

  const args = ['stash', 'push', ...(input.includeUntracked ? ['--include-untracked'] : []), '-m', message];
  const res = await runGit(repo.root, args);
  const after = await listGitStashes(ctx.workspace);
  const created = after.stashes.find((stash) =>
    !previousHashes.has(stash.hash) && stash.subject.includes(CHECKPOINT_PREFIX),
  );
  if (!created) {
    throw new Error('No checkpoint was created. The working tree may have had no changes to save.');
  }
  const bounded = truncateOutput(`${res.stdout}\n${res.stderr}`.trim());
  return {
    action: 'workspace_checkpoint_create',
    summary: `Created checkpoint "${input.label}".`,
    output: bounded.text,
    truncated: bounded.truncated,
  };
}

export async function listWorkspaceCheckpoints(workspace: Workspace) {
  const stashes = await listGitStashes(workspace);
  const checkpoints = stashes.stashes
    .filter((s) => s.subject.includes(CHECKPOINT_PREFIX))
    .map((s) => ({
      ref: s.hash,
      hash: s.hash,
      date: s.date,
      label: s.subject.slice(s.subject.indexOf(CHECKPOINT_PREFIX) + CHECKPOINT_PREFIX.length).trim(),
    }));
  return { checkpoints };
}

async function resolveWorkspaceCheckpoint(workspace: Workspace, hash: string): Promise<string> {
  if (!/^[a-f0-9]{40,64}$/i.test(hash)) {
    throw new Error('Invalid checkpoint identifier. Use the commit hash returned by the checkpoint list.');
  }
  const stashes = await listGitStashes(workspace);
  const checkpoint = stashes.stashes.find((stash) =>
    stash.hash.toLowerCase() === hash.toLowerCase() && stash.subject.includes(CHECKPOINT_PREFIX),
  );
  if (!checkpoint) {
    throw new Error('Checkpoint not found. It may have been deleted or is not an Axon checkpoint.');
  }
  return checkpoint.hash;
}

export async function compareWorkspaceCheckpoint(
  workspace: Workspace,
  input: z.infer<typeof workspaceCheckpointRefInputSchema>,
) {
  const repo = await getGitRepoContext(workspace);
  const ref = await resolveWorkspaceCheckpoint(workspace, input.ref);
  const groups = await parseNameStatusGroups(repo, [
    'diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', ref, '--', repo.pathspec,
  ]);
  const safe = await approvePathGroups(workspace, repo, groups);
  if (safe.paths.length === 0) {
    return {
      ref,
      diff: safe.hiddenCount > 0
        ? 'Changes exist only in hidden sensitive or out-of-workspace paths.'
        : 'No differences from checkpoint.',
      truncated: false,
    };
  }
  const res = await runGit(repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ref, '--', ...safe.paths]);
  const bounded = truncateOutput(res.stdout);
  return { ref, diff: bounded.text || 'No differences from checkpoint.', truncated: bounded.truncated };
}

export async function restoreWorkspaceCheckpoint(
  ctx: GitEngineContext,
  input: z.infer<typeof workspaceCheckpointRefInputSchema>,
) {
  const repo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, repo);
  const ref = await resolveWorkspaceCheckpoint(ctx.workspace, input.ref);
  const fingerprint = approvalFingerprint({ action: 'workspace_checkpoint_restore', ref });
  const grant = await ctx.approval.request(
    {
      action: 'workspace_checkpoint_restore',
      summary: `Restore checkpoint ${ref} onto the working tree (keeps the checkpoint entry).`,
      paths: [],
      undoable: false,
      warning: 'Applies stashed checkpoint changes onto the current working tree.',
    },
    fingerprint,
  );
  const currentRepo = await getGitRepoContext(ctx.workspace);
  await assertWorkspaceIsRepositoryRoot(ctx.workspace, currentRepo);
  if (currentRepo.root !== repo.root) {
    throw new Error('Git repository root changed after approval. Review and approve the operation again.');
  }
  await resolveWorkspaceCheckpoint(ctx.workspace, ref);
  grant.consume(fingerprint);

  const res = await runGit(repo.root, ['stash', 'apply', ref], { allowNonZero: true });
  const bounded = truncateOutput(`${res.stdout}\n${res.stderr}`.trim());
  return {
    action: 'workspace_checkpoint_restore',
    summary: res.exitCode === 0 ? `Restored checkpoint ${ref}.` : `Restore stopped with exit code ${res.exitCode}.`,
    output: bounded.text,
    truncated: bounded.truncated,
  };
}

export async function checkWorkspaceRelease(workspace: Workspace) {
  const repo = await getGitRepoContext(workspace);
  const [status, state, pkg, tags] = await Promise.all([
    getGitStatus(workspace),
    getOperationState(repo),
    readPackageJson(workspace),
    listGitTags(workspace),
  ]);

  const version = typeof pkg?.version === 'string' ? pkg.version : null;
  const hasChangelog = existsSync(join(workspace.root, 'CHANGELOG.md')) || existsSync(join(workspace.root, 'changelog.md'));
  const matchingTagExists = version !== null && tags.tags.some((t) => t.name === version || t.name === `v${version}`);
  const noActiveOps = !state.mergeInProgress && !state.rebaseInProgress && !state.cherryPickInProgress && !state.revertInProgress && !state.bisectInProgress;

  const checks = [
    { name: 'clean-working-tree', passed: status.clean, detail: status.clean ? 'Working tree is clean.' : `${status.entries.length} uncommitted change(s).` },
    { name: 'no-active-git-ops', passed: noActiveOps, detail: noActiveOps ? 'No merge/rebase/cherry-pick/bisect in progress.' : 'Active Git operation detected.' },
    { name: 'version-defined', passed: version !== null, detail: version ? `package.json version: ${version}` : 'No version found in package.json.' },
    { name: 'changelog-present', passed: hasChangelog, detail: hasChangelog ? 'CHANGELOG.md found.' : 'CHANGELOG.md not found; add release notes before publishing.' },
    { name: 'tag-available', passed: !matchingTagExists, detail: matchingTagExists ? `Tag v${version} already exists.` : `No conflicting tag found for ${version ?? 'unknown'}.` },
    { name: 'tests-verified', passed: false, detail: 'Not verified by this read-only check. Run the test suite with an approved test command.' },
    { name: 'build-verified', passed: false, detail: 'Not verified by this read-only check. Run the production build with an approved command.' },
  ];

  return {
    ready: checks.every((c) => c.passed),
    version,
    branch: status.branch,
    clean: status.clean,
    hasChangelog,
    matchingTagExists,
    checks,
    note: 'Local readiness check only. Tests and builds are not executed here; readiness remains false until those checks are verified. Does not publish, tag, or deploy.',
  };
}
