import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ApprovalService } from '../core/approval.js';
import { isSensitiveRelativePath } from '../core/policy.js';
import { resolveWorkspacePath, type Workspace } from '../core/workspace.js';

const execFileAsync = promisify(execFile);

export const MAX_GIT_BUFFER = 4 * 1024 * 1024;
export const MAX_GIT_OUTPUT = 50_000;
export const DEFAULT_GIT_TIMEOUT_MS = 15_000;

export interface GitEngineContext {
  readonly workspace: Workspace;
  readonly approval: ApprovalService;
}

export interface GitRepoContext {
  readonly root: string;
  readonly gitDir: string;
  readonly prefix: string;
  readonly pathspec: string;
}

export interface SafePathResult {
  readonly paths: string[];
  readonly hiddenCount: number;
}

export interface GitOperationState {
  readonly mergeInProgress: boolean;
  readonly rebaseInProgress: boolean;
  readonly cherryPickInProgress: boolean;
  readonly revertInProgress: boolean;
  readonly bisectInProgress: boolean;
}

export interface RunGitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function buildGitEnv(): NodeJS.ProcessEnv {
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
    GCM_INTERACTIVE: 'never',
  });
  return environment;
}

export function redactGitOutput(text: string): string {
  return text
    .replace(/((?:https?|ssh|git):\/\/)([^@\s/]+)@/gi, '$1***@')
    .replace(/([?&#](?:access[_-]?token|refresh[_-]?token|private[_-]?token|token|password|passwd|secret|api[_-]?key|apikey|client[_-]?secret|signature|sig|auth|credential)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED]');
}

export function redactRemoteUrl(url: string): string {
  return redactGitOutput(url.trim());
}

export function truncateOutput(raw: string, maxChars = MAX_GIT_OUTPUT): { text: string; truncated: boolean } {
  const redacted = redactGitOutput(raw);
  if (redacted.length <= maxChars) {
    return { text: redacted, truncated: false };
  }
  return { text: redacted.slice(0, maxChars), truncated: true };
}

export async function runGit(
  root: string,
  args: string[],
  options: { maxBuffer?: number; timeoutMs?: number; allowNonZero?: boolean } = {},
): Promise<RunGitResult> {
  const maxBuffer = options.maxBuffer ?? MAX_GIT_BUFFER;
  const timeout = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  try {
    const result = await execFileAsync(
      'git',
      ['--no-pager', '--literal-pathspecs', '-C', root, ...args],
      {
        encoding: 'utf8',
        timeout,
        maxBuffer,
        windowsHide: true,
        env: buildGitEnv(),
      },
    );
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: number | string;
    };
    const stdout = typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '';
    const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '';
    const exitCode = typeof err.code === 'number' ? err.code : 1;
    if (options.allowNonZero && typeof err.code === 'number') {
      return { stdout, stderr, exitCode };
    }
    const detail = redactGitOutput((stderr || stdout || err.message || 'Git command failed.').trim());
    throw new Error(detail);
  }
}

export async function getGitRepoContext(workspace: Workspace): Promise<GitRepoContext> {
  let repositoryPath: string;
  let rawGitDir: string;
  try {
    const [top, gd] = await Promise.all([
      runGit(workspace.root, ['rev-parse', '--show-toplevel']),
      runGit(workspace.root, ['rev-parse', '--absolute-git-dir']),
    ]);
    repositoryPath = top.stdout;
    rawGitDir = gd.stdout;
  } catch {
    throw new Error('The configured workspace is not inside a Git repository, or Git is unavailable.');
  }

  const root = await realpath(repositoryPath.trim());
  const gitDir = await realpath(rawGitDir.trim());
  const prefix = relative(root, workspace.root).split(sep).join('/');
  if (prefix === '..' || prefix.startsWith('../') || prefix.startsWith('/')) {
    throw new Error('The Git repository root could not be safely resolved for this workspace.');
  }

  return { root, gitDir, prefix, pathspec: prefix || '.' };
}

/** Guard repository-wide mutations when Axon is attached to a nested folder. */
export async function assertWorkspaceIsRepositoryRoot(workspace: Workspace, context: GitRepoContext): Promise<void> {
  const workspaceRoot = await realpath(workspace.root);
  if (workspaceRoot !== context.root) {
    throw new Error('This Git operation affects the entire repository. Configure the repository root as the Axon workspace before running it.');
  }
}

export function workspaceRelativeFromRepo(context: GitRepoContext, repoPath: string): string | null {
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

export function repoRelativeFromWorkspace(context: GitRepoContext, localPath: string): string {
  const normalized = localPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return context.prefix ? `${context.prefix}/${normalized}` : normalized;
}

export async function validateWorkspaceGitPath(
  workspace: Workspace,
  context: GitRepoContext,
  inputPath: string,
  options: { mustExist?: boolean } = {},
): Promise<{ localPath: string; repoPath: string }> {
  const normalized = inputPath.replaceAll('\\', '/').trim();
  if (!normalized || normalized.startsWith('-') || normalized.includes('\0')) {
    throw new Error(`Invalid Git path: ${inputPath}`);
  }
  if (isSensitiveRelativePath(normalized)) {
    throw new Error(`Access to sensitive path is blocked: ${normalized}`);
  }
  const resolved = await resolveWorkspacePath(workspace, normalized, {
    operation: 'read',
    mustExist: options.mustExist ?? false,
  });
  const localPath = relative(workspace.root, resolved).split(sep).join('/');
  if (!localPath || localPath === '..' || localPath.startsWith('../') || isSensitiveRelativePath(localPath)) {
    throw new Error(`Path is outside the workspace or sensitive: ${inputPath}`);
  }
  return { localPath, repoPath: repoRelativeFromWorkspace(context, localPath) };
}

export async function approvePathGroups(
  workspace: Workspace,
  context: GitRepoContext,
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

export function validateRevision(revision: string): string {
  const trimmed = revision.trim();
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.includes('\0')
    || trimmed.includes('..')
    || trimmed.includes('@{')
    || !/^[A-Za-z0-9][A-Za-z0-9._/@-]*(?:[~^][0-9]+)*$/.test(trimmed)
  ) {
    throw new Error('Invalid revision. Use a commit hash, branch, tag, or simple HEAD~N expression.');
  }
  return trimmed;
}

export function validateBranchName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
    || trimmed.includes('..')
    || trimmed.includes('//')
    || trimmed.includes('@{')
    || trimmed.includes('\\')
    || !/^[A-Za-z0-9._/-]{1,128}$/.test(trimmed)
  ) {
    throw new Error('Invalid branch name. Use letters, numbers, ".", "_", "-", or "/" without leading dashes or "..".');
  }
  return trimmed;
}

export function validateRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (!trimmed || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
    throw new Error('Invalid remote name. Use letters, numbers, ".", "_", or "-".');
  }
  return trimmed;
}

export function validateStashRef(ref: string): string {
  const trimmed = ref.trim();
  if (!/^stash@\{[0-9]+\}$/.test(trimmed)) {
    throw new Error('Invalid stash reference. Use the format stash@{N}.');
  }
  return trimmed;
}

export function validateCommitMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('Commit message must be non-empty and contain no NUL bytes.');
  }
  if (trimmed.length > 10_000) {
    throw new Error('Commit message exceeds the maximum length of 10,000 characters.');
  }
  return trimmed;
}

export async function getCurrentBranchName(context: GitRepoContext): Promise<string> {
  const result = await runGit(context.root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowNonZero: true });
  if (result.exitCode !== 0) {
    return 'unborn';
  }
  return result.stdout.trim() || 'HEAD';
}

export async function getHeadHash(context: GitRepoContext): Promise<string | null> {
  const result = await runGit(context.root, ['rev-parse', '--verify', 'HEAD'], { allowNonZero: true });
  if (result.exitCode !== 0) {
    return null;
  }
  return result.stdout.trim() || null;
}

export async function getOperationState(context: GitRepoContext): Promise<GitOperationState> {
  return {
    mergeInProgress: existsSync(join(context.gitDir, 'MERGE_HEAD')),
    rebaseInProgress:
      existsSync(join(context.gitDir, 'rebase-merge'))
      || existsSync(join(context.gitDir, 'rebase-apply')),
    cherryPickInProgress: existsSync(join(context.gitDir, 'CHERRY_PICK_HEAD')),
    revertInProgress: existsSync(join(context.gitDir, 'REVERT_HEAD')),
    bisectInProgress: existsSync(join(context.gitDir, 'BISECT_LOG')),
  };
}

export function assertNoCompetingOperation(state: GitOperationState, allow?: keyof GitOperationState): void {
  const active: string[] = [];
  if (state.mergeInProgress && allow !== 'mergeInProgress') active.push('merge');
  if (state.rebaseInProgress && allow !== 'rebaseInProgress') active.push('rebase');
  if (state.cherryPickInProgress && allow !== 'cherryPickInProgress') active.push('cherry-pick');
  if (state.revertInProgress && allow !== 'revertInProgress') active.push('revert');
  if (state.bisectInProgress && allow !== 'bisectInProgress') active.push('bisect');
  if (active.length > 0) {
    throw new Error(`Cannot proceed while another Git operation is in progress: ${active.join(', ')}.`);
  }
}

export async function getUnmergedPaths(context: GitRepoContext): Promise<Array<{ path: string; stages: number[] }>> {
  const result = await runGit(context.root, ['ls-files', '--unmerged', '-z', '--', context.pathspec]);
  const tokens = result.stdout.split('\0').filter(Boolean);
  const byPath = new Map<string, Set<number>>();

  for (const token of tokens) {
    const tabIndex = token.indexOf('\t');
    if (tabIndex === -1) continue;
    const meta = token.slice(0, tabIndex).trim().split(/\s+/);
    const repoPath = token.slice(tabIndex + 1);
    const stage = Number(meta[2]);
    const localPath = workspaceRelativeFromRepo(context, repoPath);
    if (!localPath || isSensitiveRelativePath(localPath)) continue;
    let stages = byPath.get(localPath);
    if (!stages) {
      stages = new Set<number>();
      byPath.set(localPath, stages);
    }
    if (Number.isInteger(stage)) {
      stages.add(stage);
    }
  }

  return [...byPath.entries()].map(([path, stages]) => ({
    path,
    stages: [...stages].sort((a, b) => a - b),
  }));
}

export async function parseNameStatusGroups(
  context: GitRepoContext,
  args: string[],
): Promise<string[][]> {
  const result = await runGit(context.root, args);
  const tokens = result.stdout.split('\0').filter((token) => token.length > 0);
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
