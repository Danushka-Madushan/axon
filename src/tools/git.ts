import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { z } from 'zod';
import { isSensitiveRelativePath } from '../core/policy.js';
import { resolveWorkspacePath, type Workspace } from '../core/workspace.js';

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER = 4 * 1024 * 1024;
const MAX_GIT_OUTPUT = 50_000;

export const gitLogInputSchema = z.object({
  maxCount: z.number().int().min(1).max(100).default(20),
});

export const gitShowInputSchema = z.object({
  revision: z.string().trim().min(1).max(128).default('HEAD'),
});

export const gitStatusOutputSchema = z.object({
  branch: z.string(),
  clean: z.boolean(),
  entries: z.array(z.object({ status: z.string(), path: z.string() })),
  truncated: z.boolean(),
});

export const gitBranchOutputSchema = z.object({
  current: z.string(),
  branches: z.array(z.string()),
  truncated: z.boolean(),
});

export const gitTextOutputSchema = z.object({
  text: z.string(),
  truncated: z.boolean(),
  hiddenSensitivePaths: z.number().int().nonnegative(),
});

export const gitLogOutputSchema = z.object({
  commits: z.array(z.object({ hash: z.string(), date: z.string(), author: z.string(), subject: z.string() })),
  truncated: z.boolean(),
});

export const gitShowOutputSchema = z.object({
  revision: z.string(),
  text: z.string(),
  truncated: z.boolean(),
  hiddenSensitivePaths: z.number().int().nonnegative(),
});

interface GitContext {
  readonly root: string;
  readonly prefix: string;
  readonly pathspec: string;
}

interface SafePathResult {
  readonly paths: string[];
  readonly hiddenCount: number;
}

async function runGit(root: string, args: string[], maxBuffer = MAX_GIT_BUFFER): Promise<string> {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
    'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL',
  ]) {
    const value = process.env[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  Object.assign(environment, {
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_EXTERNAL_DIFF: '',
  });

  const result = await execFileAsync(
    'git',
    ['--no-pager', '--literal-pathspecs', '-C', root, ...args],
    {
      encoding: 'utf8',
      timeout: 12_000,
      maxBuffer,
      windowsHide: true,
      env: environment,
    },
  );
  return result.stdout;
}

async function getGitContext(workspace: Workspace): Promise<GitContext> {
  let repositoryPath: string;
  try {
    repositoryPath = await runGit(workspace.root, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error('The configured workspace is not inside a Git repository, or Git is unavailable.');
  }

  const repositoryRoot = await realpath(repositoryPath.trim());
  const prefix = relative(repositoryRoot, workspace.root).split(sep).join('/');
  if (prefix === '..' || prefix.startsWith('../') || prefix.startsWith('/')) {
    throw new Error('The Git repository root could not be safely resolved for this workspace.');
  }

  return { root: repositoryRoot, prefix, pathspec: prefix || '.' };
}

function workspaceRelativeFromRepo(context: GitContext, repoPath: string): string | null {
  const normalized = repoPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!context.prefix) {
    return normalized;
  }
  if (normalized === context.prefix) {
    return '';
  }
  const prefix = `${context.prefix}/`;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
}

async function approvePathGroups(
  workspace: Workspace,
  context: GitContext,
  pathGroups: string[][],
): Promise<SafePathResult> {
  const safePaths: string[] = [];
  let hiddenCount = 0;

  for (const group of pathGroups) {
    const localPaths = group.map((repoPath) => workspaceRelativeFromRepo(context, repoPath));
    if (localPaths.some((localPath) =>
      localPath === null || localPath.length === 0 || isSensitiveRelativePath(localPath)
    )) {
      hiddenCount += 1;
      continue;
    }

    let approved = true;
    try {
      for (const localPath of localPaths) {
        if (localPath === null) {
          approved = false;
          break;
        }
        await resolveWorkspacePath(workspace, localPath, { operation: 'read', mustExist: false });
      }
    } catch {
      approved = false;
    }

    if (approved) {
      safePaths.push(...group);
    } else {
      hiddenCount += 1;
    }
  }

  return { paths: safePaths, hiddenCount };
}

async function getChangedPathGroups(context: GitContext, staged: boolean): Promise<string[][]> {
  const args = staged
    ? ['diff', '--cached', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--', context.pathspec]
    : ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--', context.pathspec];
  const raw = await runGit(context.root, args);
  const tokens = raw.split('\0').filter((token) => token.length > 0);
  const groups: string[][] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index] ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        groups.push([oldPath, newPath]);
        index += 2;
      }
    } else {
      const path = tokens[index + 1];
      if (path !== undefined) {
        groups.push([path]);
        index += 1;
      }
    }
  }
  return groups;
}

async function getBranchName(context: GitContext): Promise<string> {
  try {
    return (await runGit(context.root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'HEAD';
  } catch {
    return 'unknown';
  }
}

export async function getGitStatus(workspace: Workspace) {
  const context = await getGitContext(workspace);
  const raw = await runGit(context.root, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', context.pathspec,
  ]);
  const records = raw.split('\0').filter((record) => record.length > 0);
  const entries: Array<{ status: string; path: string }> = [];
  let hiddenCount = 0;

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? '';
    const status = record.slice(0, 2);
    const repoPath = record.slice(3);
    if (status.includes('R') || status.includes('C')) {
      index += 1;
    }

    const localPath = workspaceRelativeFromRepo(context, repoPath);
    if (localPath === null || localPath.length === 0 || isSensitiveRelativePath(localPath)) {
      hiddenCount += 1;
      continue;
    }
    entries.push({ status, path: localPath });
  }

  const branch = await getBranchName(context);
  const truncated = entries.length > 100;
  const visibleEntries = entries.slice(0, 100);
  return {
    branch,
    clean: visibleEntries.length === 0 && hiddenCount === 0,
    entries: visibleEntries,
    truncated,
  };
}

export async function getGitBranches(workspace: Workspace) {
  const context = await getGitContext(workspace);
  const [current, rawBranches] = await Promise.all([
    getBranchName(context),
    runGit(context.root, ['branch', '--format=%(refname:short)']),
  ]);
  const branches = rawBranches.split(/\r?\n/).filter(Boolean);
  return {
    current,
    branches: branches.slice(0, 200),
    truncated: branches.length > 200,
  };
}

async function readDiff(workspace: Workspace, staged: boolean) {
  const context = await getGitContext(workspace);
  const changedPathGroups = await getChangedPathGroups(context, staged);
  const safe = await approvePathGroups(workspace, context, changedPathGroups);
  if (safe.paths.length === 0) {
    return { text: 'No visible changes.', truncated: false, hiddenSensitivePaths: safe.hiddenCount };
  }

  const diffArgs = staged
    ? ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', '--', ...safe.paths]
    : ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', '--', ...safe.paths];
  const rawDiff = await runGit(context.root, diffArgs);
  return {
    text: rawDiff.slice(0, MAX_GIT_OUTPUT),
    truncated: rawDiff.length > MAX_GIT_OUTPUT,
    hiddenSensitivePaths: safe.hiddenCount,
  };
}

export async function getGitDiff(workspace: Workspace) {
  return readDiff(workspace, false);
}

export async function getGitStagedDiff(workspace: Workspace) {
  return readDiff(workspace, true);
}

export async function getGitLog(workspace: Workspace, maxCount: number) {
  const context = await getGitContext(workspace);
  const raw = await runGit(context.root, [
    'log', `--max-count=${maxCount}`, '--date=iso-strict', '--format=%H%x09%ad%x09%an%x09%s', '--', context.pathspec,
  ]);
  const visibleRaw = raw.slice(0, MAX_GIT_OUTPUT);
  const commits = visibleRaw.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash = '', date = '', author = '', ...subjectParts] = line.split('\t');
    return { hash, date, author, subject: subjectParts.join('\t') };
  });
  return { commits, truncated: raw.length > MAX_GIT_OUTPUT };
}

export async function getGitShow(workspace: Workspace, revision: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^][0-9]+)?$/.test(revision) || revision.includes('..')) {
    throw new Error('Invalid revision. Use a commit hash, branch, tag or a simple HEAD~N expression.');
  }

  const context = await getGitContext(workspace);
  const commit = (await runGit(context.root, ['rev-parse', '--verify', `${revision}^{commit}`])).trim();
  const changedRaw = await runGit(context.root, [
    'diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '--find-renames', commit, '--', context.pathspec,
  ]);
  const changedTokens = changedRaw.split('\0').filter(Boolean);
  const changedGroups: string[][] = [];
  for (let index = 0; index < changedTokens.length; index += 1) {
    const status = changedTokens[index] ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = changedTokens[index + 1];
      const newPath = changedTokens[index + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        changedGroups.push([oldPath, newPath]);
        index += 2;
      }
    } else {
      const path = changedTokens[index + 1];
      if (path !== undefined) {
        changedGroups.push([path]);
        index += 1;
      }
    }
  }
  const safe = await approvePathGroups(workspace, context, changedGroups);
  if (safe.paths.length === 0) {
    return {
      revision: commit,
      text: 'No visible file changes in this commit. Sensitive or out-of-workspace paths were hidden.',
      truncated: false,
      hiddenSensitivePaths: safe.hiddenCount,
    };
  }

  const rawShow = await runGit(context.root, [
    'show', '--format=fuller', '--no-ext-diff', '--no-textconv', '--no-color', commit, '--', ...safe.paths,
  ]);
  return {
    revision: commit,
    text: rawShow.slice(0, MAX_GIT_OUTPUT),
    truncated: rawShow.length > MAX_GIT_OUTPUT,
    hiddenSensitivePaths: safe.hiddenCount,
  };
}