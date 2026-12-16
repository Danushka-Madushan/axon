import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { WorkspaceError } from './errors.js';
import { isProtectedWritePath, isSensitiveRelativePath } from './policy.js';

export interface Workspace {
  readonly root: string;
}

export type WorkspaceOperation = 'read' | 'write' | 'search';

export interface ResolvePathOptions {
  readonly operation?: WorkspaceOperation;
  readonly allowSensitive?: boolean;
  readonly mustExist?: boolean;
  readonly allowHardLinks?: boolean;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === '' || (
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

function validateRelativeInput(inputPath: string): string[] {
  if (inputPath.includes('\0') || inputPath.includes(':')) {
    throw new WorkspaceError('INVALID_PATH', 'The path contains a forbidden character.');
  }

  if (isAbsolute(inputPath) || win32.isAbsolute(inputPath) || inputPath.startsWith('\\\\')) {
    throw new WorkspaceError('INVALID_PATH', 'Only workspace-relative paths are accepted.');
  }

  const parts = inputPath.split(/[\\/]+/).filter((part) => part.length > 0 && part !== '.');
  if (parts.some((part) => part === '..')) {
    throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', 'Parent-directory traversal is not allowed.');
  }

  if (parts.some((part) => /[<>"|?*]/.test(part) || part.endsWith('.') || part.endsWith(' '))) {
    throw new WorkspaceError('INVALID_PATH', 'The path contains a character that is not portable across supported platforms.');
  }

  if (parts.some((part) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part))) {
    throw new WorkspaceError('INVALID_PATH', 'Windows device names are not valid workspace paths.');
  }

  return parts;
}

export async function createWorkspace(rootPath: string): Promise<Workspace> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(resolve(rootPath));
    const info = await lstat(canonicalRoot);
    if (!info.isDirectory()) {
      throw new WorkspaceError('INVALID_WORKSPACE_ROOT', 'The configured workspace root is not a directory.');
    }
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw error;
    }
    throw new WorkspaceError('INVALID_WORKSPACE_ROOT', `Cannot access workspace root: ${rootPath}`);
  }

  return { root: canonicalRoot };
}

/**
 * Resolve a workspace-relative path and reject symlinks at every existing
 * component. Rejecting all workspace symlinks is intentionally conservative:
 * it also prevents a broken symlink from being followed by a later write.
 */
export async function resolveWorkspacePath(
  workspace: Workspace,
  inputPath: string,
  options: ResolvePathOptions = {},
): Promise<string> {
  const parts = validateRelativeInput(inputPath);
  const operation = options.operation ?? 'read';
  const relativePath = parts.join(sep);
  const candidate = resolve(workspace.root, relativePath);

  if (!isWithinRoot(workspace.root, candidate)) {
    throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', 'The requested path resolves outside the workspace.');
  }

  if (relativePath.length > 0 && !options.allowSensitive && isSensitiveRelativePath(relativePath)) {
    throw new WorkspaceError('SENSITIVE_PATH', 'Access to this sensitive path is blocked by default.');
  }

  if (operation === 'write' && isProtectedWritePath(relativePath)) {
    throw new WorkspaceError('PROTECTED_PATH', 'LocalBridge state and Git metadata are not writable through workspace tools.');
  }

  let current = workspace.root;
  let missing = false;

  for (const part of parts) {
    current = join(current, part);
    if (missing) {
      continue;
    }

    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new WorkspaceError('SYMLINK_NOT_ALLOWED', 'Workspace paths containing symbolic links are blocked.');
      }

      if (info.isFile() && info.nlink > 1 && !options.allowHardLinks) {
        throw new WorkspaceError('HARDLINK_NOT_ALLOWED', 'Files with multiple hard links are blocked because their other link locations cannot be verified.');
      }
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw error;
      }
      if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        missing = true;
        continue;
      }
      throw error;
    }
  }

  if (missing && options.mustExist) {
    throw new WorkspaceError('PATH_NOT_FOUND', 'The requested path does not exist.');
  }

  if (!missing) {
    const canonicalCandidate = await realpath(candidate);
    if (!isWithinRoot(workspace.root, canonicalCandidate)) {
      throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', 'The canonical path resolves outside the workspace.');
    }
    return canonicalCandidate;
  }

  return candidate;
}

export function getWorkspaceRelativePath(workspace: Workspace, absolutePath: string): string {
  if (!isWithinRoot(workspace.root, absolutePath)) {
    throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', 'The path is outside the workspace.');
  }
  return relative(workspace.root, absolutePath);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}