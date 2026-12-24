import { z } from 'zod';
import { approvalFingerprint } from '../core/approval.js';
import { isSensitiveRelativePath } from '../core/policy.js';
import type { Workspace } from '../core/workspace.js';
import {
  approvePathGroups,
  getCurrentBranchName,
  getGitRepoContext,
  getOperationState,
  getUnmergedPaths,
  parseNameStatusGroups,
  redactRemoteUrl,
  runGit,
  truncateOutput,
  validateBranchName,
  validateRemoteName,
  validateRevision,
  validateWorkspaceGitPath,
  workspaceRelativeFromRepo,
} from './git-common.js';

export const gitRemoteInfoInputSchema = z.object({
  remote: z.string().trim().min(1).max(64).default('origin'),
});

export const gitDiffFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  staged: z.boolean().default(false),
});

export const gitDiffBranchInputSchema = z.object({
  base: z.string().trim().min(1).max(128),
  target: z.string().trim().min(1).max(128).optional(),
});

export const gitDiffCommitInputSchema = z.object({
  commit: z.string().trim().min(1).max(128),
  compareWith: z.string().trim().min(1).max(128).optional(),
});

export const gitDiffStagedInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).max(50).optional(),
});

export const gitLogSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  author: z.string().trim().min(1).max(128).optional(),
  since: z.string().trim().min(1).max(64).optional(),
  until: z.string().trim().min(1).max(64).optional(),
  path: z.string().trim().min(1).max(1024).optional(),
  maxCount: z.number().int().min(1).max(100).default(25),
});

export const gitFileHistoryInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  maxCount: z.number().int().min(1).max(100).default(25),
});

export const gitBlameInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  revision: z.string().trim().min(1).max(128).optional(),
});

export const gitCommitDetailsInputSchema = z.object({
  commit: z.string().trim().min(1).max(128).default('HEAD'),
  includePatch: z.boolean().default(false),
});

export const gitRangeDiffInputSchema = z.object({
  rangeA: z.string().trim().min(1).max(256),
  rangeB: z.string().trim().min(1).max(256),
});

export const gitShowFileInputSchema = z.object({
  revision: z.string().trim().min(1).max(128).default('HEAD'),
  path: z.string().trim().min(1).max(1024),
});

export const gitConflictReadInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
});

export const gitCleanPreviewInputSchema = z.object({
  includeDirectories: z.boolean().default(false),
});

// Output schemas
export const gitRemoteListOutputSchema = z.object({
  remotes: z.array(z.object({
    name: z.string(),
    fetchUrl: z.string(),
    pushUrl: z.string(),
  })),
});

export const gitRemoteInfoOutputSchema = z.object({
  name: z.string(),
  fetchUrl: z.string(),
  pushUrl: z.string(),
  currentBranch: z.string(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative().nullable(),
  behind: z.number().int().nonnegative().nullable(),
  trackingBranches: z.array(z.string()),
  truncated: z.boolean(),
});

export const gitStashListOutputSchema = z.object({
  stashes: z.array(z.object({
    ref: z.string(),
    hash: z.string(),
    date: z.string(),
    subject: z.string(),
  })),
  truncated: z.boolean(),
});

export const gitScopedTextOutputSchema = z.object({
  text: z.string(),
  truncated: z.boolean(),
  hiddenSensitivePaths: z.number().int().nonnegative(),
});

export const gitCommitListOutputSchema = z.object({
  commits: z.array(z.object({
    hash: z.string(),
    date: z.string(),
    author: z.string(),
    subject: z.string(),
  })),
  truncated: z.boolean(),
});

export const gitBlameOutputSchema = z.object({
  path: z.string(),
  lines: z.array(z.object({
    lineNumber: z.number().int().positive(),
    commit: z.string(),
    author: z.string(),
    date: z.string(),
    content: z.string(),
  })),
  truncated: z.boolean(),
});

export const gitCommitDetailsOutputSchema = z.object({
  hash: z.string(),
  parents: z.array(z.string()),
  author: z.string(),
  authorDate: z.string(),
  subject: z.string(),
  body: z.string(),
  changedFiles: z.array(z.object({ status: z.string(), path: z.string() })),
  hiddenSensitivePaths: z.number().int().nonnegative(),
  patch: z.string().nullable(),
  truncated: z.boolean(),
});

export const gitShowFileOutputSchema = z.object({
  revision: z.string(),
  path: z.string(),
  content: z.string(),
  truncated: z.boolean(),
});

export const gitConflictStatusOutputSchema = z.object({
  mergeInProgress: z.boolean(),
  rebaseInProgress: z.boolean(),
  cherryPickInProgress: z.boolean(),
  revertInProgress: z.boolean(),
  bisectInProgress: z.boolean(),
  unmerged: z.array(z.object({
    path: z.string(),
    stages: z.array(z.number().int()),
  })),
});

export const gitConflictReadOutputSchema = z.object({
  path: z.string(),
  base: z.string().nullable(),
  ours: z.string().nullable(),
  theirs: z.string().nullable(),
  truncated: z.boolean(),
});

export const gitCleanPreviewOutputSchema = z.object({
  paths: z.array(z.string()),
  hiddenSensitivePaths: z.number().int().nonnegative(),
  previewHash: z.string(),
  truncated: z.boolean(),
});

export async function listGitRemotes(workspace: Workspace) {
  const context = await getGitRepoContext(workspace);
  const result = await runGit(context.root, ['remote', '-v']);
  const byName = new Map<string, { fetchUrl: string; pushUrl: string }>();

  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name = '', rawUrl = '', kind = ''] = match;
    if (!name) continue;
    let entry = byName.get(name);
    if (!entry) {
      entry = { fetchUrl: '', pushUrl: '' };
      byName.set(name, entry);
    }
    const safeUrl = redactRemoteUrl(rawUrl);
    if (kind === 'fetch') entry.fetchUrl = safeUrl;
    if (kind === 'push') entry.pushUrl = safeUrl;
  }

  return {
    remotes: [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, urls]) => ({ name, fetchUrl: urls.fetchUrl, pushUrl: urls.pushUrl })),
  };
}

export async function getGitRemoteInfo(workspace: Workspace, input: z.infer<typeof gitRemoteInfoInputSchema>) {
  const remote = validateRemoteName(input.remote);
  const context = await getGitRepoContext(workspace);
  const remotes = await listGitRemotes(workspace);
  const found = remotes.remotes.find((item) => item.name === remote);
  if (!found) {
    throw new Error(`Remote not found: ${remote}`);
  }

  const currentBranch = await getCurrentBranchName(context);
  let upstream: string | null = null;
  let ahead: number | null = null;
  let behind: number | null = null;

  if (currentBranch !== 'HEAD' && currentBranch !== 'unborn') {
    const upResult = await runGit(
      context.root,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      { allowNonZero: true },
    );
    if (upResult.exitCode === 0) {
      upstream = upResult.stdout.trim() || null;
      if (upstream) {
        const counts = await runGit(
          context.root,
          ['rev-list', '--left-right', '--count', `${upstream}...HEAD`],
          { allowNonZero: true },
        );
        if (counts.exitCode === 0) {
          const [bStr = '0', aStr = '0'] = counts.stdout.trim().split(/\s+/);
          behind = Number.parseInt(bStr, 10) || 0;
          ahead = Number.parseInt(aStr, 10) || 0;
        }
      }
    }
  }

  const refs = await runGit(context.root, [
    'for-each-ref', '--format=%(refname:short)', `refs/remotes/${remote}`,
  ]);
  const allBranches = refs.stdout.split(/\r?\n/).filter((line) => line && !line.endsWith('/HEAD'));
  return {
    name: remote,
    fetchUrl: found.fetchUrl,
    pushUrl: found.pushUrl,
    currentBranch,
    upstream,
    ahead,
    behind,
    trackingBranches: allBranches.slice(0, 100),
    truncated: allBranches.length > 100,
  };
}

export async function listGitStashes(workspace: Workspace) {
  const context = await getGitRepoContext(workspace);
  const result = await runGit(context.root, [
    'stash', 'list', '--date=iso-strict', '--format=%gd%x09%H%x09%ad%x09%gs',
  ]);
  const lines = result.stdout.split(/\r?\n/).filter(Boolean);
  const stashes = lines.slice(0, 50).map((line) => {
    const [ref = '', hash = '', date = '', ...subjectParts] = line.split('\t');
    return { ref, hash, date, subject: subjectParts.join('\t') };
  });
  return { stashes, truncated: lines.length > 50 };
}

export async function getGitDiffFile(workspace: Workspace, input: z.infer<typeof gitDiffFileInputSchema>) {
  const context = await getGitRepoContext(workspace);
  const target = await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false });
  const args = [
    'diff',
    ...(input.staged ? ['--cached'] : []),
    '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', '--', target.repoPath,
  ];
  const result = await runGit(context.root, args);
  const bounded = truncateOutput(result.stdout);
  return { text: bounded.text || 'No visible changes.', truncated: bounded.truncated, hiddenSensitivePaths: 0 };
}

export async function getGitDiffBranch(workspace: Workspace, input: z.infer<typeof gitDiffBranchInputSchema>) {
  const base = validateRevision(input.base);
  const target = input.target ? validateRevision(input.target) : null;
  const context = await getGitRepoContext(workspace);

  const rangeArgs = target ? [base, target] : [base];
  const groups = await parseNameStatusGroups(context, [
    'diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', ...rangeArgs, '--', context.pathspec,
  ]);
  const safe = await approvePathGroups(workspace, context, groups);
  if (safe.paths.length === 0) {
    return { text: 'No visible changes.', truncated: false, hiddenSensitivePaths: safe.hiddenCount };
  }
  const result = await runGit(context.root, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', ...rangeArgs, '--', ...safe.paths,
  ]);
  const bounded = truncateOutput(result.stdout);
  return { text: bounded.text, truncated: bounded.truncated, hiddenSensitivePaths: safe.hiddenCount };
}

export async function getGitDiffCommit(workspace: Workspace, input: z.infer<typeof gitDiffCommitInputSchema>) {
  const commit = validateRevision(input.commit);
  const compareWith = input.compareWith ? validateRevision(input.compareWith) : null;
  const context = await getGitRepoContext(workspace);

  const commitHash = (await runGit(context.root, ['rev-parse', '--verify', `${commit}^{commit}`])).stdout.trim();
  let diffRange: string[];
  if (compareWith) {
    const otherHash = (await runGit(context.root, ['rev-parse', '--verify', `${compareWith}^{commit}`])).stdout.trim();
    diffRange = [otherHash, commitHash];
  } else {
    const parentRes = await runGit(context.root, ['rev-parse', '--verify', `${commitHash}^`], { allowNonZero: true });
    diffRange = parentRes.exitCode === 0 ? [parentRes.stdout.trim(), commitHash] : ['--root', commitHash];
  }

  const groups = await parseNameStatusGroups(context, [
    'diff-tree', '--no-commit-id', '--name-status', '-r', '-z', '--find-renames', ...diffRange, '--', context.pathspec,
  ]);
  const safe = await approvePathGroups(workspace, context, groups);
  if (safe.paths.length === 0) {
    return { text: 'No visible changes.', truncated: false, hiddenSensitivePaths: safe.hiddenCount };
  }
  const result = await runGit(context.root, [
    'diff-tree', '-p', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3',
    ...diffRange, '--', ...safe.paths,
  ]);
  const bounded = truncateOutput(result.stdout);
  return { text: bounded.text, truncated: bounded.truncated, hiddenSensitivePaths: safe.hiddenCount };
}

export async function getGitDiffStagedScoped(workspace: Workspace, input: z.infer<typeof gitDiffStagedInputSchema>) {
  const context = await getGitRepoContext(workspace);
  let targetPaths: string[];
  let hiddenCount = 0;

  if (input.paths && input.paths.length > 0) {
    const validated: string[] = [];
    for (const p of input.paths) {
      const resolved = await validateWorkspaceGitPath(workspace, context, p, { mustExist: false });
      validated.push(resolved.repoPath);
    }
    targetPaths = validated;
  } else {
    const groups = await parseNameStatusGroups(context, [
      'diff', '--cached', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--', context.pathspec,
    ]);
    const safe = await approvePathGroups(workspace, context, groups);
    targetPaths = safe.paths;
    hiddenCount = safe.hiddenCount;
  }

  if (targetPaths.length === 0) {
    return { text: 'No visible staged changes.', truncated: false, hiddenSensitivePaths: hiddenCount };
  }
  const result = await runGit(context.root, [
    'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', '--', ...targetPaths,
  ]);
  const bounded = truncateOutput(result.stdout);
  return { text: bounded.text || 'No visible staged changes.', truncated: bounded.truncated, hiddenSensitivePaths: hiddenCount };
}

export async function searchGitLog(workspace: Workspace, input: z.infer<typeof gitLogSearchInputSchema>) {
  const context = await getGitRepoContext(workspace);
  let pathspec = context.pathspec;
  if (input.path) {
    pathspec = (await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false })).repoPath;
  }
  const args = [
    'log',
    `--max-count=${input.maxCount}`,
    '--date=iso-strict',
    '--format=%H%x09%ad%x09%an%x09%s',
    '--fixed-strings',
  ];
  if (input.query) args.push(`--grep=${input.query}`);
  if (input.author) args.push(`--author=${input.author}`);
  if (input.since) args.push(`--since=${input.since}`);
  if (input.until) args.push(`--until=${input.until}`);
  args.push('--', pathspec);

  const result = await runGit(context.root, args);
  const bounded = truncateOutput(result.stdout);
  const commits = bounded.text.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash = '', date = '', author = '', ...subjectParts] = line.split('\t');
    return { hash, date, author, subject: subjectParts.join('\t') };
  });
  return { commits, truncated: bounded.truncated };
}

export async function getGitFileHistory(workspace: Workspace, input: z.infer<typeof gitFileHistoryInputSchema>) {
  const context = await getGitRepoContext(workspace);
  const target = await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false });
  const result = await runGit(context.root, [
    'log', '--follow', `--max-count=${input.maxCount}`, '--date=iso-strict',
    '--format=%H%x09%ad%x09%an%x09%s', '--', target.repoPath,
  ]);
  const bounded = truncateOutput(result.stdout);
  const commits = bounded.text.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash = '', date = '', author = '', ...subjectParts] = line.split('\t');
    return { hash, date, author, subject: subjectParts.join('\t') };
  });
  return { commits, truncated: bounded.truncated };
}

export async function getGitBlame(workspace: Workspace, input: z.infer<typeof gitBlameInputSchema>) {
  const context = await getGitRepoContext(workspace);
  const target = await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false });
  const args = ['blame', '--porcelain'];
  if (input.startLine !== undefined || input.endLine !== undefined) {
    const start = input.startLine ?? 1;
    const end = input.endLine ?? start + 200;
    if (end < start) {
      throw new Error('endLine must be greater than or equal to startLine.');
    }
    args.push('-L', `${start},${end}`);
  }
  if (input.revision) {
    args.push(validateRevision(input.revision));
  }
  args.push('--', target.repoPath);

  const result = await runGit(context.root, args);
  const rawLines = result.stdout.split(/\r?\n/);
  const lines: Array<{ lineNumber: number; commit: string; author: string; date: string; content: string }> = [];
  let currentCommit = '';
  let currentLineNumber = 0;
  let currentAuthor = '';
  let currentDate = '';
  const commitCache = new Map<string, { author: string; date: string }>();

  for (const raw of rawLines) {
    const header = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(raw);
    if (header) {
      currentCommit = header[1] ?? '';
      currentLineNumber = Number.parseInt(header[2] ?? '0', 10);
      const cached = commitCache.get(currentCommit);
      currentAuthor = cached?.author ?? '';
      currentDate = cached?.date ?? '';
      continue;
    }
    if (raw.startsWith('author ')) {
      currentAuthor = raw.slice('author '.length);
    } else if (raw.startsWith('author-time ')) {
      const epoch = Number.parseInt(raw.slice('author-time '.length), 10);
      currentDate = Number.isFinite(epoch) ? new Date(epoch * 1000).toISOString() : '';
    } else if (raw.startsWith('\t')) {
      commitCache.set(currentCommit, { author: currentAuthor, date: currentDate });
      lines.push({
        lineNumber: currentLineNumber,
        commit: currentCommit.slice(0, 12),
        author: currentAuthor,
        date: currentDate,
        content: raw.slice(1),
      });
      if (lines.length >= 400) break;
    }
  }

  return { path: target.localPath, lines, truncated: lines.length >= 400 && rawLines.length > lines.length };
}

export async function getGitCommitDetails(workspace: Workspace, input: z.infer<typeof gitCommitDetailsInputSchema>) {
  const revision = validateRevision(input.commit);
  const context = await getGitRepoContext(workspace);
  const commit = (await runGit(context.root, ['rev-parse', '--verify', `${revision}^{commit}`])).stdout.trim();
  const meta = await runGit(context.root, [
    'show', '--no-patch', '--date=iso-strict', '--format=%H%x00%P%x00%an%x00%ad%x00%s%x00%b', commit,
  ]);
  const [hash = commit, parentsRaw = '', author = '', authorDate = '', subject = '', body = ''] = meta.stdout.split('\0');
  const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];

  const statusResult = await runGit(context.root, [
    'diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '--find-renames', commit, '--', context.pathspec,
  ]);
  const tokens = statusResult.stdout.split('\0').filter(Boolean);
  const changedFiles: Array<{ status: string; path: string }> = [];
  const safeRepoPaths: string[] = [];
  let hiddenCount = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i] ?? '';
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const paths = isRenameOrCopy ? [tokens[i + 1] ?? '', tokens[i + 2] ?? ''] : [tokens[i + 1] ?? ''];
    i += isRenameOrCopy ? 2 : 1;
    const localPaths = paths.map((p) => workspaceRelativeFromRepo(context, p));
    if (localPaths.some((lp) => lp === null || lp.length === 0 || isSensitiveRelativePath(lp))) {
      hiddenCount += 1;
      continue;
    }
    const displayPath = localPaths[localPaths.length - 1] ?? '';
    changedFiles.push({ status, path: displayPath });
    safeRepoPaths.push(...paths.filter(Boolean));
  }

  let patch: string | null = null;
  let truncated = false;
  if (input.includePatch && safeRepoPaths.length > 0) {
    const patchResult = await runGit(context.root, [
      'show', '--format=', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', commit, '--', ...safeRepoPaths,
    ]);
    const bounded = truncateOutput(patchResult.stdout);
    patch = bounded.text;
    truncated = bounded.truncated;
  }

  return {
    hash,
    parents,
    author,
    authorDate,
    subject,
    body: body.trim(),
    changedFiles: changedFiles.slice(0, 200),
    hiddenSensitivePaths: hiddenCount,
    patch,
    truncated: truncated || changedFiles.length > 200,
  };
}

function validateRangeExpr(expr: string): string {
  const trimmed = expr.trim();
  const match = /^([A-Za-z0-9][A-Za-z0-9._/@~^-]*)\.\.\.?([A-Za-z0-9][A-Za-z0-9._/@~^-]*)$/.exec(trimmed);
  if (!match) {
    throw new Error('Invalid commit range. Use the format A..B or A...B.');
  }
  return trimmed;
}

export async function getGitRangeDiff(workspace: Workspace, input: z.infer<typeof gitRangeDiffInputSchema>) {
  const rangeA = validateRangeExpr(input.rangeA);
  const rangeB = validateRangeExpr(input.rangeB);
  const context = await getGitRepoContext(workspace);
  const result = await runGit(context.root, ['range-diff', '--no-color', rangeA, rangeB]);
  const bounded = truncateOutput(result.stdout);
  return { text: bounded.text || 'No differences between ranges.', truncated: bounded.truncated, hiddenSensitivePaths: 0 };
}

export async function getGitShowFile(workspace: Workspace, input: z.infer<typeof gitShowFileInputSchema>) {
  const revision = validateRevision(input.revision);
  const context = await getGitRepoContext(workspace);
  const target = await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false });
  const result = await runGit(context.root, ['show', `${revision}:${target.repoPath}`]);
  const bounded = truncateOutput(result.stdout);
  return { revision, path: target.localPath, content: bounded.text, truncated: bounded.truncated };
}

export async function getGitConflictStatus(workspace: Workspace) {
  const context = await getGitRepoContext(workspace);
  const [state, unmerged] = await Promise.all([
    getOperationState(context),
    getUnmergedPaths(context),
  ]);
  return { ...state, unmerged };
}

export async function readGitConflict(workspace: Workspace, input: z.infer<typeof gitConflictReadInputSchema>) {
  const context = await getGitRepoContext(workspace);
  const target = await validateWorkspaceGitPath(workspace, context, input.path, { mustExist: false });

  async function readStage(stage: 1 | 2 | 3): Promise<string | null> {
    const res = await runGit(context.root, ['show', `:${stage}:${target.repoPath}`], { allowNonZero: true });
    if (res.exitCode !== 0) return null;
    return res.stdout;
  }

  const [baseRaw, oursRaw, theirsRaw] = await Promise.all([readStage(1), readStage(2), readStage(3)]);
  const limit = Math.floor(50_000 / 3);
  const truncateMaybe = (val: string | null) => {
    if (val === null) return { text: null, truncated: false };
    const res = truncateOutput(val, limit);
    return { text: res.text, truncated: res.truncated };
  };
  const base = truncateMaybe(baseRaw);
  const ours = truncateMaybe(oursRaw);
  const theirs = truncateMaybe(theirsRaw);
  return {
    path: target.localPath,
    base: base.text,
    ours: ours.text,
    theirs: theirs.text,
    truncated: base.truncated || ours.truncated || theirs.truncated,
  };
}

export async function previewGitClean(workspace: Workspace, input: z.infer<typeof gitCleanPreviewInputSchema>) {
  const context = await getGitRepoContext(workspace);
  const args = ['clean', '-n', ...(input.includeDirectories ? ['-d'] : []), '--', context.pathspec];
  const result = await runGit(context.root, args);
  const paths: string[] = [];
  let hiddenSensitivePaths = 0;

  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const match = /^Would remove (.+)$/.exec(line);
    if (!match) continue;
    const rawPath = (match[1] ?? '').trim().replace(/\/$/, '');
    const localPath = workspaceRelativeFromRepo(context, rawPath);
    if (!localPath || isSensitiveRelativePath(localPath)) {
      hiddenSensitivePaths += 1;
      continue;
    }
    paths.push(localPath);
  }

  paths.sort();
  const visible = paths.slice(0, 200);
  const previewHash = approvalFingerprint({ includeDirectories: input.includeDirectories, paths });
  return {
    paths: visible,
    hiddenSensitivePaths,
    previewHash,
    truncated: paths.length > 200,
  };
}

export { validateBranchName };
