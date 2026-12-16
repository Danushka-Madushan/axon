import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, sep } from 'node:path';
import safeRegex from 'safe-regex2';
import { z } from 'zod';
import { WorkspaceError } from '../core/errors.js';
import { isSensitiveRelativePath, shouldIgnoreDirectory } from '../core/policy.js';
import {
  getWorkspaceRelativePath,
  resolveWorkspacePath,
  type Workspace,
} from '../core/workspace.js';

const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const MAX_READ_LINE_CHARS = 400;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_WALK_ENTRIES = 10_000;
const MAX_SEARCH_FILES = 5_000;
const MAX_SEARCH_BYTES = 32 * 1024 * 1024;

export const listFilesInputSchema = z.object({
  path: z.string().trim().default('.'),
  recursive: z.boolean().default(false),
  maxDepth: z.number().int().min(1).max(8).default(3),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});

export const listFilesOutputSchema = z.object({
  directory: z.string(),
  entries: z.array(z.object({
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    size: z.number().int().nonnegative().nullable(),
    modifiedAt: z.string().nullable(),
  })),
  returnedCount: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  scanLimited: z.boolean(),
});

export const readFileInputSchema = z.object({
  path: z.string().trim().min(1),
  offset: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(100).default(100),
});

export const readFileOutputSchema = z.object({
  path: z.string(),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  lines: z.array(z.object({ line: z.number().int().positive(), text: z.string(), truncated: z.boolean() })),
  nextOffset: z.number().int().positive().nullable(),
});

export const searchFileInputSchema = z.object({
  query: z.string().min(1).max(200),
  path: z.string().trim().default('.'),
  isRegex: z.boolean().default(false),
  caseSensitive: z.boolean().default(true),
  include: z.string().max(256).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});

export const searchFileOutputSchema = z.object({
  matches: z.array(z.object({ path: z.string(), line: z.number().int().positive(), text: z.string() })),
  returnedCount: z.number().int().nonnegative(),
  scannedFiles: z.number().int().nonnegative(),
  skippedLargeFiles: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  scanLimited: z.boolean(),
});

export const globFilesInputSchema = z.object({
  pattern: z.string().trim().min(1).max(256),
  path: z.string().trim().default('.'),
  maxDepth: z.number().int().min(1).max(12).default(8),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});

export const globFilesOutputSchema = z.object({
  pattern: z.string(),
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() })),
  returnedCount: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  scanLimited: z.boolean(),
});

export const workspaceInfoOutputSchema = z.object({
  root: z.string(),
  name: z.string(),
  projectType: z.string(),
  markers: z.array(z.string()),
  visibleRootEntryCount: z.number().int().nonnegative(),
});

export const environmentOutputSchema = z.object({
  platform: z.string(),
  architecture: z.string(),
  runtime: z.enum(['node', 'bun']),
  runtimeVersion: z.string(),
});

export type ListFilesInput = z.infer<typeof listFilesInputSchema>;
export type ReadFileInput = z.infer<typeof readFileInputSchema>;
export type SearchFileInput = z.infer<typeof searchFileInputSchema>;
export type GlobFilesInput = z.infer<typeof globFilesInputSchema>;

interface InternalEntry {
  readonly path: string;
  readonly absolutePath: string;
  readonly kind: 'file' | 'directory';
  readonly size: number | null;
  readonly modifiedAt: string | null;
}

interface WalkResult {
  readonly entries: InternalEntry[];
  readonly scanLimited: boolean;
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, 'en', { sensitivity: 'base' }) || left.localeCompare(right, 'en');
}

function toWorkspacePath(absolutePath: string, workspace: Workspace): string {
  return getWorkspaceRelativePath(workspace, absolutePath).split(sep).join('/') || '.';
}

function joinWorkspacePath(parent: string, child: string): string {
  return parent === '.' ? child : `${parent.replace(/\/$/, '')}/${child}`;
}

async function walkWorkspace(
  workspace: Workspace,
  startPath: string,
  maxDepth: number,
  maxEntries = MAX_WALK_ENTRIES,
): Promise<WalkResult> {
  const absoluteStart = await resolveWorkspacePath(workspace, startPath, {
    operation: 'read',
    mustExist: true,
  });
  const startInfo = await lstat(absoluteStart);
  if (!startInfo.isDirectory()) {
    throw new Error(`The requested path is not a directory: ${startPath}`);
  }

  const entries: InternalEntry[] = [];
  let scanLimited = false;

  async function visit(directoryPath: string, relativeDirectory: string, depth: number): Promise<void> {
    if (entries.length >= maxEntries) {
      scanLimited = true;
      return;
    }

    const children = await readdir(directoryPath, { withFileTypes: true });
    children.sort((a, b) => compareNames(a.name, b.name));

    for (const child of children) {
      if (entries.length >= maxEntries) {
        scanLimited = true;
        return;
      }

      const childRelative = joinWorkspacePath(relativeDirectory, child.name);
      if (child.isSymbolicLink() || isSensitiveRelativePath(childRelative)) {
        continue;
      }
      if (child.isDirectory() && shouldIgnoreDirectory(child.name)) {
        continue;
      }
      if (!child.isDirectory() && !child.isFile()) {
        continue;
      }

      let absoluteChild: string;
      try {
        absoluteChild = await resolveWorkspacePath(workspace, childRelative, {
          operation: 'read',
          mustExist: true,
        });
      } catch (error) {
        if (error instanceof WorkspaceError && (
          error.code === 'SYMLINK_NOT_ALLOWED' ||
          error.code === 'HARDLINK_NOT_ALLOWED' ||
          error.code === 'SENSITIVE_PATH' ||
          error.code === 'PATH_NOT_FOUND'
        )) {
          continue;
        }
        throw error;
      }

      const info = await lstat(absoluteChild);
      const isDirectory = info.isDirectory();
      const entry: InternalEntry = {
        path: toWorkspacePath(absoluteChild, workspace),
        absolutePath: absoluteChild,
        kind: isDirectory ? 'directory' : 'file',
        size: isDirectory ? null : info.size,
        modifiedAt: info.mtime.toISOString(),
      };
      entries.push(entry);

      if (isDirectory && depth < maxDepth) {
        await visit(absoluteChild, childRelative, depth + 1);
      }
    }
  }

  const relativeStart = toWorkspacePath(absoluteStart, workspace);
  await visit(absoluteStart, relativeStart, 1);
  return { entries, scanLimited };
}

export async function listWorkspaceFiles(workspace: Workspace, input: ListFilesInput) {
  const maxDepth = input.recursive ? input.maxDepth : 1;
  const result = await walkWorkspace(workspace, input.path, maxDepth);
  const page = result.entries.slice(input.offset, input.offset + input.limit);
  const hasMore = input.offset + page.length < result.entries.length || result.scanLimited;

  return {
    directory: toWorkspacePath(
      await resolveWorkspacePath(workspace, input.path, { operation: 'read', mustExist: true }),
      workspace,
    ),
    entries: page.map(({ path, kind, size, modifiedAt }) => ({ path, kind, size, modifiedAt })),
    returnedCount: page.length,
    nextOffset: hasMore && page.length > 0 ? input.offset + page.length : null,
    scanLimited: result.scanLimited,
  };
}

export async function readWorkspaceFile(workspace: Workspace, input: ReadFileInput) {
  const absolutePath = await resolveWorkspacePath(workspace, input.path, {
    operation: 'read',
    mustExist: true,
  });
  const info = await lstat(absolutePath);
  if (!info.isFile()) {
    throw new Error('The requested path is not a regular file.');
  }
  if (info.size > MAX_READ_FILE_BYTES) {
    throw new Error(`File exceeds the ${MAX_READ_FILE_BYTES}-byte read limit. Narrow the file or split it before reading.`);
  }

  const buffer = await readFile(absolutePath);
  if (buffer.includes(0)) {
    throw new Error('The requested file appears to be binary and cannot be returned as UTF-8 text.');
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('The requested file is not valid UTF-8. Non-UTF-8 files are not re-encoded.');
  }

  const lines = text.length === 0 ? [] : text.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines.at(-1) === '' && /(?:\r\n|\r|\n)$/.test(text)) {
    lines.pop();
  }
  if (lines.length > 0 && input.offset > lines.length) {
    throw new Error(`Line offset ${input.offset} is beyond the end of the file (${lines.length} lines).`);
  }

  const selected = lines.slice(input.offset - 1, input.offset - 1 + input.limit);
  const nextLine = input.offset + selected.length;

  return {
    path: toWorkspacePath(absolutePath, workspace),
    sha256: createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.byteLength,
    totalLines: lines.length,
    lines: selected.map((line, index) => ({
      line: input.offset + index,
      text: line.slice(0, MAX_READ_LINE_CHARS),
      truncated: line.length > MAX_READ_LINE_CHARS,
    })),
    nextOffset: nextLine <= lines.length ? nextLine : null,
  };
}

function globToRegExp(pattern: string): RegExp {
  if (pattern.split(/[\\/]+/).some((part) => part === '..')) {
    throw new Error('Glob patterns cannot contain parent-directory traversal.');
  }

  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        index += 1;
        if (pattern[index + 1] === '/') {
          index += 1;
          expression += '(?:.*/)?';
        } else {
          expression += '.*';
        }
      } else {
        expression += '[^/]*';
      }
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += character?.replace(/[|\\{}()[\]^$+?.]/g, '\\$&') ?? '';
    }
  }
  expression += '$';
  return new RegExp(expression, 'i');
}

export async function globWorkspaceFiles(workspace: Workspace, input: GlobFilesInput) {
  const matcher = globToRegExp(input.pattern.replaceAll('\\', '/'));
  const absoluteStart = await resolveWorkspacePath(workspace, input.path, { operation: 'read', mustExist: true });
  const scopePath = toWorkspacePath(absoluteStart, workspace);
  const result = await walkWorkspace(workspace, input.path, input.maxDepth);
  const files = result.entries
    .filter((entry) => {
      if (entry.kind !== 'file') return false;
      const scopedPath = scopePath === '.' ? entry.path : entry.path.slice(scopePath.length + 1);
      return matcher.test(scopedPath);
    })
    .map((entry) => ({ path: entry.path, size: entry.size ?? 0 }));
  const page = files.slice(input.offset, input.offset + input.limit);
  const hasMore = input.offset + page.length < files.length || result.scanLimited;

  return {
    pattern: input.pattern,
    files: page,
    returnedCount: page.length,
    nextOffset: hasMore && page.length > 0 ? input.offset + page.length : null,
    scanLimited: result.scanLimited,
  };
}

export async function searchWorkspaceFiles(workspace: Workspace, input: SearchFileInput) {
  let matcher: RegExp | undefined;
  if (input.isRegex) {
    if (!safeRegex(input.query)) {
      throw new Error('This regular expression is potentially unsafe. Simplify the expression and try again.');
    }
    try {
      matcher = new RegExp(input.query, input.caseSensitive ? '' : 'i');
    } catch {
      throw new Error('The regular expression is invalid.');
    }
  }

  const includeMatcher = input.include ? globToRegExp(input.include.replaceAll('\\', '/')) : undefined;
  const absoluteStart = await resolveWorkspacePath(workspace, input.path, { operation: 'read', mustExist: true });
  const scopePath = toWorkspacePath(absoluteStart, workspace);
  const result = await walkWorkspace(workspace, input.path, 12, MAX_SEARCH_FILES);
  const candidates = result.entries.filter((entry) => entry.kind === 'file' && (
    includeMatcher === undefined || includeMatcher.test(
      scopePath === '.' ? entry.path : entry.path.slice(scopePath.length + 1),
    )
  ));
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let scannedFiles = 0;
  let skippedLargeFiles = 0;
  let scannedBytes = 0;
  const needed = input.offset + input.limit + 1;
  let scanLimited = result.scanLimited;

  for (const candidate of candidates) {
    if (matches.length >= needed) {
      break;
    }
    if (scannedFiles >= MAX_SEARCH_FILES || scannedBytes >= MAX_SEARCH_BYTES) {
      scanLimited = true;
      break;
    }
    if ((candidate.size ?? 0) > MAX_SEARCH_FILE_BYTES) {
      skippedLargeFiles += 1;
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(candidate.absolutePath);
    } catch {
      continue;
    }
    scannedFiles += 1;
    scannedBytes += buffer.byteLength;
    if (buffer.includes(0)) {
      continue;
    }

    let fileText: string;
    try {
      fileText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch {
      continue;
    }

    const lines = fileText.split(/\r\n|\n|\r/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === undefined) {
        continue;
      }
      const found = matcher
        ? matcher.test(line)
        : (input.caseSensitive ? line : line.toLowerCase()).includes(
          input.caseSensitive ? input.query : input.query.toLowerCase(),
        );
      if (found) {
        matches.push({ path: candidate.path, line: index + 1, text: line.slice(0, 300) });
        if (matches.length >= needed) {
          break;
        }
      }
    }
  }

  const page = matches.slice(input.offset, input.offset + input.limit);
  const hasMoreMatches = matches.length > input.offset + input.limit;

  return {
    matches: page,
    returnedCount: page.length,
    scannedFiles,
    skippedLargeFiles,
    nextOffset: hasMoreMatches ? input.offset + page.length : null,
    scanLimited,
  };
}

const knownMarkers = [
  'package.json', 'pnpm-workspace.yaml', 'pyproject.toml', 'requirements.txt',
  'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  '*.sln', '*.csproj', 'composer.json', 'Gemfile', 'deno.json', 'bun.lockb',
];

function projectTypeFromMarkers(markers: string[]): string {
  if (markers.some((name) => ['package.json', 'pnpm-workspace.yaml', 'deno.json', 'bun.lockb'].includes(name))) return 'javascript-typescript';
  if (markers.some((name) => ['pyproject.toml', 'requirements.txt'].includes(name))) return 'python';
  if (markers.includes('Cargo.toml')) return 'rust';
  if (markers.includes('go.mod')) return 'go';
  if (markers.some((name) => ['pom.xml', 'build.gradle', 'build.gradle.kts'].includes(name))) return 'java';
  if (markers.some((name) => name.endsWith('.sln') || name.endsWith('.csproj'))) return 'dotnet';
  if (markers.includes('composer.json')) return 'php';
  if (markers.includes('Gemfile')) return 'ruby';
  return 'unknown';
}

export async function getWorkspaceInfo(workspace: Workspace) {
  const rootItems = await readdir(workspace.root, { withFileTypes: true });
  const visibleItems = rootItems.filter((item) =>
    !item.isSymbolicLink() &&
    !isSensitiveRelativePath(item.name) &&
    !(item.isDirectory() && shouldIgnoreDirectory(item.name)),
  );
  const names = new Set(visibleItems.map((item) => item.name));
  const markers = knownMarkers.filter((marker) => {
    if (marker.startsWith('*')) {
      const extension = marker.slice(1);
      return visibleItems.some((item) => item.isFile() && item.name.toLowerCase().endsWith(extension));
    }
    return names.has(marker);
  });

  return {
    root: workspace.root,
    name: basename(workspace.root),
    projectType: projectTypeFromMarkers(markers),
    markers,
    visibleRootEntryCount: visibleItems.length,
  };
}

export function getSafeEnvironment() {
  const bunVersion = (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun;
  return {
    platform: process.platform,
    architecture: process.arch,
    runtime: bunVersion ? 'bun' as const : 'node' as const,
    runtimeVersion: bunVersion ?? process.versions.node,
  };
}