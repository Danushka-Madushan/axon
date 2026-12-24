import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { isSensitiveRelativePath, shouldIgnoreDirectory } from '../core/policy.js';
import { resolveWorkspacePath, type Workspace } from '../core/workspace.js';
import { getGitStatus } from './git.js';
import { redactGitOutput } from './git-common.js';

const MAX_SCAN_FILES = 500;
const MAX_FILE_BYTES = 256 * 1024;
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.cs', '.rb', '.php',
]);

// Input schemas
export const projectMapInputSchema = z.object({
  maxDepth: z.number().int().min(1).max(6).default(3),
  maxEntries: z.number().int().min(10).max(200).default(100),
});

export const projectDependencyGraphInputSchema = z.object({
  maxFiles: z.number().int().min(10).max(300).default(150),
});

export const projectSymbolSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(120),
  kind: z.enum(['any', 'function', 'class', 'interface', 'type', 'const']).default('any'),
  language: z.enum(['any', 'ts', 'js', 'py', 'go', 'rs']).default('any'),
  maxResults: z.number().int().min(1).max(100).default(40),
});

export const projectFindCallersInputSchema = z.object({
  symbol: z.string().trim().min(1).max(120),
  maxResults: z.number().int().min(1).max(100).default(40),
});

export const projectFindImplementationsInputSchema = z.object({
  symbol: z.string().trim().min(1).max(120),
  maxResults: z.number().int().min(1).max(100).default(40),
});

export const projectChangeImpactInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).max(100).optional(),
});

// Output schemas
export const projectMapOutputSchema = z.object({
  root: z.string(),
  directories: z.array(z.object({ path: z.string(), fileCount: z.number().int().nonnegative() })),
  keyFiles: z.array(z.string()),
  totalFilesScanned: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const projectDependencyGraphOutputSchema = z.object({
  internalEdges: z.array(z.object({ from: z.string(), to: z.string() })),
  externalPackages: z.array(z.string()),
  scannedFiles: z.number().int().nonnegative(),
  analysisMode: z.literal('static-heuristic'),
  truncated: z.boolean(),
});

export const projectSymbolSearchOutputSchema = z.object({
  symbols: z.array(z.object({
    name: z.string(),
    kind: z.string(),
    path: z.string(),
    line: z.number().int().positive(),
    exported: z.boolean(),
  })),
  scannedFiles: z.number().int().nonnegative(),
  analysisMode: z.literal('static-heuristic'),
  truncated: z.boolean(),
});

export const projectReferencesOutputSchema = z.object({
  symbol: z.string(),
  matches: z.array(z.object({
    path: z.string(),
    line: z.number().int().positive(),
    snippet: z.string(),
  })),
  scannedFiles: z.number().int().nonnegative(),
  analysisMode: z.literal('static-heuristic'),
  truncated: z.boolean(),
});

export const projectEntryPointsOutputSchema = z.object({
  entryPoints: z.array(z.object({
    kind: z.string(),
    path: z.string(),
    source: z.string(),
  })),
});

export const projectConfigSummaryOutputSchema = z.object({
  configs: z.array(z.object({
    file: z.string(),
    summary: z.string(),
  })),
  scripts: z.array(z.object({
    name: z.string(),
    command: z.string(),
    category: z.string(),
  })),
});

export const projectChangeImpactOutputSchema = z.object({
  changedPaths: z.array(z.string()),
  directDependents: z.array(z.string()),
  relatedTests: z.array(z.string()),
  suggestedChecks: z.array(z.string()),
  analysisMode: z.literal('static-heuristic'),
});

export const projectDetectToolingOutputSchema = z.object({
  languages: z.array(z.string()),
  packageManager: z.string().nullable(),
  frameworks: z.array(z.string()),
  buildTools: z.array(z.string()),
  testRunners: z.array(z.string()),
  linters: z.array(z.string()),
  formatters: z.array(z.string()),
  typeCheckers: z.array(z.string()),
});

export const projectListScriptsOutputSchema = z.object({
  packageManager: z.string().nullable(),
  scripts: z.array(z.object({
    name: z.string(),
    command: z.string(),
    category: z.string(),
  })),
});

interface ScannedFile {
  readonly relPath: string;
  readonly absPath: string;
  readonly ext: string;
}

async function scanWorkspaceFiles(
  workspace: Workspace,
  options: { maxFiles?: number; maxDepth?: number; sourceOnly?: boolean } = {},
): Promise<{ files: ScannedFile[]; dirs: Map<string, number>; truncated: boolean }> {
  const maxFiles = options.maxFiles ?? MAX_SCAN_FILES;
  const maxDepth = options.maxDepth ?? 8;
  const files: ScannedFile[] = [];
  const dirs = new Map<string, number>();
  let truncated = false;

  let rootReal: string;
  try {
    rootReal = await realpath(workspace.root);
  } catch {
    return { files, dirs, truncated };
  }

  function isInsideWorkspace(candidate: string): boolean {
    const rel = relative(rootReal, candidate);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  }

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      const dirInfo = await lstat(currentDir);
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return;
      const canonicalDir = await realpath(currentDir);
      if (!isInsideWorkspace(canonicalDir)) return;
      entries = await readdir(canonicalDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const absPath = join(currentDir, entry.name);
      let info;
      let canonicalPath: string;
      try {
        info = await lstat(absPath);
        if (info.isSymbolicLink()) continue;
        canonicalPath = await realpath(absPath);
        if (!isInsideWorkspace(canonicalPath)) continue;
      } catch {
        continue;
      }
      const relPath = relative(rootReal, canonicalPath).split(sep).join('/');
      if (!relPath || isSensitiveRelativePath(relPath)) continue;

      if (info.isDirectory()) {
        if (shouldIgnoreDirectory(entry.name)) continue;
        if (!dirs.has(relPath) && depth < maxDepth) {
          dirs.set(relPath, 0);
        }
        if (depth < maxDepth) {
          await walk(canonicalPath, depth + 1);
        }
      } else if (info.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        const parentRel = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '.';
        if (dirs.has(parentRel)) {
          dirs.set(parentRel, (dirs.get(parentRel) ?? 0) + 1);
        }
        if (options.sourceOnly && !SOURCE_EXTENSIONS.has(ext)) continue;
        files.push({ relPath, absPath: canonicalPath, ext });
      }
    }
  }

  dirs.set('.', 0);
  await walk(rootReal, 0);
  return { files, dirs, truncated };
}

async function readTextIfSmall(workspace: Workspace, absPath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const rootReal = await realpath(workspace.root);
    const canonicalPath = await realpath(absPath);
    const rel = relative(rootReal, canonicalPath);
    if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return null;
    const pathInfo = await lstat(absPath);
    if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) return null;
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    handle = await open(canonicalPath, fsConstants.O_RDONLY | noFollow);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    const currentPath = await realpath(absPath);
    const currentInfo = await lstat(currentPath);
    if (currentPath !== canonicalPath || currentInfo.isSymbolicLink()
      || currentInfo.dev !== info.dev || currentInfo.ino !== info.ino) return null;
    return await handle.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface PackageJsonShape {
  name?: string;
  version?: string;
  main?: string;
  module?: string;
  bin?: string | Record<string, string>;
  exports?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: Record<string, string>;
}

export async function readPackageJson(workspace: Workspace): Promise<PackageJsonShape | null> {
  try {
    const abs = await resolveWorkspacePath(workspace, 'package.json', { operation: 'read', mustExist: true });
    const raw = await readFile(abs, 'utf8');
    return JSON.parse(raw) as PackageJsonShape;
  } catch {
    return null;
  }
}

function classifyScript(name: string, command: string): string {
  const n = name.toLowerCase();
  const c = command.toLowerCase();
  if (n.includes('typecheck') || n === 'tc' || c.includes('tsc --noemit')) return 'typecheck';
  if (n.includes('coverage') || c.includes('--coverage')) return 'coverage';
  if (n.includes('lint') || c.includes('eslint') || c.includes('oxlint')) return 'lint';
  if (n.includes('format:check') || (n.includes('format') && c.includes('--check'))) return 'format_check';
  if (n.includes('format') || n === 'fmt' || c.includes('prettier')) return 'format';
  if (n.includes('test')) return 'test';
  if (n.includes('build') || n.includes('compile')) return 'build';
  if (n.includes('dev') || n.includes('start')) return 'run';
  return 'other';
}

function extToLanguage(ext: string): string {
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.py') return 'py';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rs';
  return 'other';
}

const KEY_FILE_NAMES = new Set([
  'package.json', 'tsconfig.json', 'tsconfig.build.json', 'pyproject.toml', 'requirements.txt',
  'cargo.toml', 'go.mod', 'readme.md', 'makefile', 'dockerfile', '.oxlintrc.json', '.eslintrc.json',
  'vitest.config.ts', 'jest.config.js', 'jest.config.ts', 'vite.config.ts', 'next.config.js',
]);

export async function getProjectMap(workspace: Workspace, input: z.infer<typeof projectMapInputSchema>) {
  const scan = await scanWorkspaceFiles(workspace, { maxDepth: input.maxDepth, maxFiles: MAX_SCAN_FILES });
  const directories = [...scan.dirs.entries()]
    .map(([path, fileCount]) => ({ path, fileCount }))
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, input.maxEntries);

  const keyFiles = scan.files
    .filter((f) => {
      const base = f.relPath.includes('/') ? f.relPath.slice(f.relPath.lastIndexOf('/') + 1) : f.relPath;
      return KEY_FILE_NAMES.has(base.toLowerCase());
    })
    .map((f) => f.relPath)
    .slice(0, 60);

  return {
    root: workspace.root,
    directories,
    keyFiles,
    totalFilesScanned: scan.files.length,
    truncated: scan.truncated || scan.dirs.size > input.maxEntries,
  };
}

export async function getProjectDependencyGraph(
  workspace: Workspace,
  input: z.infer<typeof projectDependencyGraphInputSchema>,
) {
  const scan = await scanWorkspaceFiles(workspace, { maxFiles: input.maxFiles, sourceOnly: true });
  const internalEdges: Array<{ from: string; to: string }> = [];
  const externalSet = new Set<string>();
  const importRegex = /(?:import\s+(?:[^'"]*from\s+)?|export\s+[^'"]*from\s+|require\s*\(\s*)['"]([^'"]+)['"]/g;

  for (const file of scan.files) {
    const content = await readTextIfSmall(workspace, file.absPath);
    if (!content) continue;
    importRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = importRegex.exec(content)) !== null) {
      const spec = match[1]?.trim();
      if (!spec) continue;
      if (spec.startsWith('.')) {
        if (internalEdges.length < 400) {
          internalEdges.push({ from: file.relPath, to: spec });
        }
      } else if (!spec.startsWith('node:')) {
        const pkgName = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0] ?? spec;
        externalSet.add(pkgName);
      }
    }
  }

  return {
    internalEdges,
    externalPackages: [...externalSet].sort().slice(0, 200),
    scannedFiles: scan.files.length,
    analysisMode: 'static-heuristic' as const,
    truncated: scan.truncated || internalEdges.length >= 400,
  };
}

export async function searchProjectSymbols(
  workspace: Workspace,
  input: z.infer<typeof projectSymbolSearchInputSchema>,
) {
  const scan = await scanWorkspaceFiles(workspace, { maxFiles: MAX_SCAN_FILES, sourceOnly: true });
  const queryLower = input.query.toLowerCase();
  const symbols: Array<{ name: string; kind: string; path: string; line: number; exported: boolean }> = [];

  const jsTsRegex = /^(export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|type|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
  const pyRegex = /^(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const goRustRegex = /^(pub\s+)?(func|fn|type|struct|trait|interface)\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/;

  for (const file of scan.files) {
    if (symbols.length >= input.maxResults) break;
    const lang = extToLanguage(file.ext);
    if (input.language !== 'any' && lang !== input.language) continue;
    const content = await readTextIfSmall(workspace, file.absPath);
    if (!content) continue;
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      if (symbols.length >= input.maxResults) break;
      const line = (lines[i] ?? '').trimStart();
      let name = '';
      let kind = '';
      let exported = false;

      if (lang === 'ts' || lang === 'js') {
        const m = jsTsRegex.exec(line);
        if (m) {
          exported = Boolean(m[1]);
          kind = m[2] ?? '';
          name = m[3] ?? '';
        }
      } else if (lang === 'py') {
        const m = pyRegex.exec(line);
        if (m) {
          kind = m[1] === 'def' ? 'function' : 'class';
          name = m[2] ?? '';
          exported = !name.startsWith('_');
        }
      } else if (lang === 'go' || lang === 'rs') {
        const m = goRustRegex.exec(line);
        if (m) {
          exported = Boolean(m[1]) || /^[A-Z]/.test(m[3] ?? '');
          const rawKind = m[2] ?? '';
          kind = rawKind === 'func' || rawKind === 'fn' ? 'function' : rawKind === 'trait' ? 'interface' : rawKind === 'struct' ? 'class' : rawKind;
          name = m[3] ?? '';
        }
      }

      if (!name) continue;
      if (input.kind !== 'any' && kind !== input.kind) continue;
      if (!name.toLowerCase().includes(queryLower)) continue;

      symbols.push({ name, kind, path: file.relPath, line: i + 1, exported });
    }
  }

  return {
    symbols,
    scannedFiles: scan.files.length,
    analysisMode: 'static-heuristic' as const,
    truncated: scan.truncated || symbols.length >= input.maxResults,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function findProjectCallers(
  workspace: Workspace,
  input: z.infer<typeof projectFindCallersInputSchema>,
) {
  const scan = await scanWorkspaceFiles(workspace, { maxFiles: MAX_SCAN_FILES, sourceOnly: true });
  const pattern = new RegExp(`\\b${escapeRegExp(input.symbol)}\\s*\\(`);
  const matches: Array<{ path: string; line: number; snippet: string }> = [];

  for (const file of scan.files) {
    if (matches.length >= input.maxResults) break;
    const content = await readTextIfSmall(workspace, file.absPath);
    if (!content || !content.includes(input.symbol)) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (matches.length >= input.maxResults) break;
      const line = lines[i] ?? '';
      if (pattern.test(line)) {
        matches.push({ path: file.relPath, line: i + 1, snippet: line.trim().slice(0, 200) });
      }
    }
  }

  return {
    symbol: input.symbol,
    matches,
    scannedFiles: scan.files.length,
    analysisMode: 'static-heuristic' as const,
    truncated: scan.truncated || matches.length >= input.maxResults,
  };
}

export async function findProjectImplementations(
  workspace: Workspace,
  input: z.infer<typeof projectFindImplementationsInputSchema>,
) {
  const scan = await scanWorkspaceFiles(workspace, { maxFiles: MAX_SCAN_FILES, sourceOnly: true });
  const escaped = escapeRegExp(input.symbol);
  const pattern = new RegExp(`\\b(?:implements|extends)\\s+[^{]*\\b${escaped}\\b|\\bimpl\\b[^{]*\\b${escaped}\\b|\\bclass\\s+[A-Za-z0-9_]+\\s*\\([^)]*\\b${escaped}\\b`);
  const matches: Array<{ path: string; line: number; snippet: string }> = [];

  for (const file of scan.files) {
    if (matches.length >= input.maxResults) break;
    const content = await readTextIfSmall(workspace, file.absPath);
    if (!content || !content.includes(input.symbol)) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (matches.length >= input.maxResults) break;
      const line = lines[i] ?? '';
      if (pattern.test(line)) {
        matches.push({ path: file.relPath, line: i + 1, snippet: line.trim().slice(0, 200) });
      }
    }
  }

  return {
    symbol: input.symbol,
    matches,
    scannedFiles: scan.files.length,
    analysisMode: 'static-heuristic' as const,
    truncated: scan.truncated || matches.length >= input.maxResults,
  };
}

export async function getProjectEntryPoints(workspace: Workspace) {
  const entryPoints: Array<{ kind: string; path: string; source: string }> = [];
  const pkg = await readPackageJson(workspace);
  if (pkg) {
    if (typeof pkg.main === 'string') entryPoints.push({ kind: 'library', path: pkg.main, source: 'package.json:main' });
    if (typeof pkg.module === 'string') entryPoints.push({ kind: 'module', path: pkg.module, source: 'package.json:module' });
    if (typeof pkg.bin === 'string') {
      entryPoints.push({ kind: 'cli', path: pkg.bin, source: 'package.json:bin' });
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const [binName, binPath] of Object.entries(pkg.bin)) {
        entryPoints.push({ kind: 'cli', path: binPath, source: `package.json:bin.${binName}` });
      }
    }
  }

  const scan = await scanWorkspaceFiles(workspace, { maxDepth: 3, maxFiles: 250, sourceOnly: true });
  for (const file of scan.files) {
    const lower = file.relPath.toLowerCase();
    if (/(?:^|\/)(?:main|index|app|server)\.(?:ts|js|py|go|rs)$/.test(lower)) {
      entryPoints.push({ kind: 'application', path: file.relPath, source: 'convention' });
    } else if (/(?:^|\/)(?:tests?|__tests__)\//.test(lower) || /\.(?:test|spec)\.(?:ts|js|tsx|jsx)$/.test(lower)) {
      if (entryPoints.filter((e) => e.kind === 'test').length < 10) {
        entryPoints.push({ kind: 'test', path: file.relPath, source: 'convention' });
      }
    }
  }

  return { entryPoints: entryPoints.slice(0, 50) };
}

export async function detectProjectTooling(workspace: Workspace) {
  const scan = await scanWorkspaceFiles(workspace, { maxDepth: 2, maxFiles: 200 });
  const names = new Set(scan.files.map((f) => f.relPath.toLowerCase()));
  const exts = new Set(scan.files.map((f) => f.ext));
  const pkg = await readPackageJson(workspace);
  const allDeps = { ...pkg?.dependencies, ...pkg?.devDependencies };

  const languages: string[] = [];
  if (exts.has('.ts') || exts.has('.tsx') || names.has('tsconfig.json')) languages.push('typescript');
  if (exts.has('.js') || exts.has('.jsx') || names.has('package.json')) languages.push('javascript');
  if (exts.has('.py') || names.has('pyproject.toml')) languages.push('python');
  if (exts.has('.go') || names.has('go.mod')) languages.push('go');
  if (exts.has('.rs') || names.has('cargo.toml')) languages.push('rust');

  let packageManager: string | null = null;
  if (names.has('pnpm-lock.yaml')) packageManager = 'pnpm';
  else if (names.has('yarn.lock')) packageManager = 'yarn';
  else if (names.has('bun.lockb') || names.has('bun.lock')) packageManager = 'bun';
  else if (names.has('package-lock.json') || names.has('package.json')) packageManager = 'npm';
  else if (names.has('poetry.lock')) packageManager = 'poetry';
  else if (names.has('cargo.lock')) packageManager = 'cargo';

  const frameworks: string[] = [];
  for (const [dep, label] of [
    ['react', 'react'], ['next', 'nextjs'], ['vue', 'vue'], ['svelte', 'svelte'],
    ['hono', 'hono'], ['express', 'express'], ['fastify', 'fastify'],
    ['@modelcontextprotocol/server', 'mcp'],
  ] as const) {
    if (dep in allDeps) frameworks.push(label);
  }

  const buildTools: string[] = [];
  if ('typescript' in allDeps || names.has('tsconfig.build.json')) buildTools.push('tsc');
  if ('vite' in allDeps) buildTools.push('vite');
  if ('esbuild' in allDeps) buildTools.push('esbuild');
  if (names.has('cargo.toml')) buildTools.push('cargo');

  const testRunners: string[] = [];
  if ('vitest' in allDeps) testRunners.push('vitest');
  if ('jest' in allDeps) testRunners.push('jest');
  if ('tsx' in allDeps || pkg?.scripts?.['test']?.includes('node --test')) testRunners.push('node:test');
  if (names.has('pytest.ini') || names.has('pyproject.toml')) testRunners.push('pytest');

  const linters: string[] = [];
  if ('oxlint' in allDeps || names.has('.oxlintrc.json')) linters.push('oxlint');
  if ('eslint' in allDeps || names.has('.eslintrc.json')) linters.push('eslint');

  const formatters: string[] = [];
  if ('prettier' in allDeps) formatters.push('prettier');
  if ('biome' in allDeps || '@biomejs/biome' in allDeps) formatters.push('biome');

  const typeCheckers: string[] = [];
  if ('typescript' in allDeps || names.has('tsconfig.json')) typeCheckers.push('tsc');
  if ('mypy' in allDeps) typeCheckers.push('mypy');

  return { languages, packageManager, frameworks, buildTools, testRunners, linters, formatters, typeCheckers };
}

export async function listProjectScripts(workspace: Workspace) {
  const pkg = await readPackageJson(workspace);
  const tooling = await detectProjectTooling(workspace);
  const scripts = Object.entries(pkg?.scripts ?? {}).map(([name, command]) => ({
    name,
    command: redactGitOutput(command),
    category: classifyScript(name, command),
  }));
  return { packageManager: tooling.packageManager, scripts };
}

export async function getProjectConfigSummary(workspace: Workspace) {
  const configs: Array<{ file: string; summary: string }> = [];
  const pkg = await readPackageJson(workspace);
  if (pkg) {
    const depCount = Object.keys(pkg.dependencies ?? {}).length;
    const devDepCount = Object.keys(pkg.devDependencies ?? {}).length;
    const engines = pkg.engines ? Object.entries(pkg.engines).map(([k, v]) => `${k} ${v}`).join(', ') : 'unspecified';
    configs.push({
      file: 'package.json',
      summary: `name=${pkg.name ?? 'unknown'}, version=${pkg.version ?? 'unknown'}, engines=[${engines}], deps=${depCount}, devDeps=${devDepCount}`,
    });
  }

  for (const cfgFile of ['tsconfig.json', 'tsconfig.build.json', '.oxlintrc.json']) {
    try {
      const abs = await resolveWorkspacePath(workspace, cfgFile, { operation: 'read', mustExist: true });
      const raw = await readFile(abs, 'utf8');
      configs.push({ file: cfgFile, summary: redactGitOutput(raw.slice(0, 600)) });
    } catch {
      // Optional config not present
    }
  }

  const scriptInfo = await listProjectScripts(workspace);
  return { configs, scripts: scriptInfo.scripts };
}

export async function estimateProjectChangeImpact(
  workspace: Workspace,
  input: z.infer<typeof projectChangeImpactInputSchema>,
) {
  let changedPaths = input.paths ?? [];
  if (changedPaths.length === 0) {
    try {
      const status = await getGitStatus(workspace);
      changedPaths = status.entries.map((e) => e.path);
    } catch {
      changedPaths = [];
    }
  }

  const changedBasenames = new Set(
    changedPaths.map((p) => {
      const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
      return base.replace(/\.[^.]+$/, '');
    }).filter((b) => b.length > 0),
  );

  const scan = await scanWorkspaceFiles(workspace, { maxFiles: MAX_SCAN_FILES, sourceOnly: true });
  const directDependents: string[] = [];
  const relatedTests: string[] = [];

  for (const file of scan.files) {
    if (changedPaths.includes(file.relPath)) continue;
    const content = await readTextIfSmall(workspace, file.absPath);
    if (!content) continue;
    const isHit = [...changedBasenames].some((base) => content.includes(`/${base}`) || content.includes(`'${base}`) || content.includes(`"${base}`));
    if (!isHit) continue;
    if (/\.(?:test|spec)\.(?:ts|js|tsx|jsx)$/.test(file.relPath) || file.relPath.startsWith('tests/')) {
      relatedTests.push(file.relPath);
    } else {
      directDependents.push(file.relPath);
    }
  }

  const scriptInfo = await listProjectScripts(workspace);
  const categories = new Set(scriptInfo.scripts.map((s) => s.category));
  const suggestedChecks: string[] = [];
  if (categories.has('typecheck')) suggestedChecks.push('project_typecheck');
  if (categories.has('lint')) suggestedChecks.push('project_lint');
  if (categories.has('test')) suggestedChecks.push('project_test');
  if (categories.has('build')) suggestedChecks.push('project_build');

  return {
    changedPaths: changedPaths.slice(0, 100),
    directDependents: directDependents.slice(0, 100),
    relatedTests: relatedTests.slice(0, 100),
    suggestedChecks,
    analysisMode: 'static-heuristic' as const,
  };
}
