import { open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import type { Workspace } from '../core/workspace.js';
import { runWorkspaceCommand, type CommandContext } from './commands.js';
import { listProjectScripts, readPackageJson } from './project-intel.js';

const PACKAGE_NAME_REGEX = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
const VERSION_RANGE_REGEX = /^[A-Za-z0-9^~<>=.*+|_ -]{1,64}$/;

const RESTRICTED_LICENSE_REGEX = /\b(?:AGPL|GPL|LGPL|SSPL|UNLICENSED|PROPRIETARY|SEE LICENSE)\b/i;

export const dependencyTreeInputSchema = z.object({
  depth: z.number().int().min(0).max(5).default(2),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const dependencyAddInputSchema = z.object({
  packages: z.array(z.object({
    name: z.string().trim().min(1).max(214),
    version: z.string().trim().min(1).max(64).optional(),
  })).min(1).max(20),
  type: z.enum(['prod', 'dev', 'optional']).default('prod'),
  ignoreScripts: z.boolean().default(true),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const dependencyRemoveInputSchema = z.object({
  packages: z.array(z.string().trim().min(1).max(214)).min(1).max(20),
  ignoreScripts: z.boolean().default(true),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const dependencyUpdateInputSchema = z.object({
  packages: z.array(z.string().trim().min(1).max(214)).max(20).default([]),
  ignoreScripts: z.boolean().default(true),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const dependencyListOutputSchema = z.object({
  dependencies: z.array(z.object({
    name: z.string(),
    version: z.string(),
    type: z.enum(['prod', 'dev', 'peer', 'optional']),
  })),
  totalCount: z.number().int().nonnegative(),
});

export const dependencyLicenseReportOutputSchema = z.object({
  packages: z.array(z.object({
    name: z.string(),
    version: z.string(),
    license: z.string(),
    flagged: z.boolean(),
  })),
  flaggedCount: z.number().int().nonnegative(),
  summary: z.string(),
});

export const dependencyCommandOutputSchema = z.object({
  action: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  exitCode: z.number().int().nullable(),
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  output: z.string(),
  truncated: z.boolean(),
});

function validatePackageName(name: string): string {
  const trimmed = name.trim();
  if (!PACKAGE_NAME_REGEX.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('..')) {
    throw new Error(`Invalid package name: "${name}".`);
  }
  return trimmed;
}

function validateVersionRange(version: string): string {
  const trimmed = version.trim();
  if (!VERSION_RANGE_REGEX.test(trimmed) || trimmed.startsWith('-')) {
    throw new Error(`Invalid version range: "${version}".`);
  }
  return trimmed;
}

async function resolvePackageManager(workspace: Workspace): Promise<'npm' | 'pnpm' | 'yarn' | 'bun'> {
  const scripts = await listProjectScripts(workspace);
  if (scripts.packageManager === 'pnpm' || scripts.packageManager === 'yarn' || scripts.packageManager === 'bun') {
    return scripts.packageManager;
  }
  return 'npm';
}

async function getIgnoreScriptsFlag(workspace: Workspace, pm: 'npm' | 'pnpm' | 'yarn' | 'bun'): Promise<string> {
  if (pm === 'yarn') {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(join(workspace.root, 'yarn.lock'), 'r');
      const buffer = Buffer.alloc(512);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (/^__metadata:\s*$/m.test(buffer.toString('utf8', 0, bytesRead))) return '--mode=skip-build';
    } catch {
      // Yarn Classic remains the conservative fallback when no Berry lockfile is present.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return '--ignore-scripts';
}

export async function listDependencies(workspace: Workspace) {
  const pkg = await readPackageJson(workspace);
  if (!pkg) {
    throw new Error('No package.json found in the workspace root.');
  }

  const rawPkg = pkg as Record<string, Record<string, string> | undefined>;
  const dependencies: Array<{ name: string; version: string; type: 'prod' | 'dev' | 'peer' | 'optional' }> = [];

  for (const [key, type] of [
    ['dependencies', 'prod'],
    ['devDependencies', 'dev'],
    ['peerDependencies', 'peer'],
    ['optionalDependencies', 'optional'],
  ] as const) {
    const map = rawPkg[key];
    if (!map || typeof map !== 'object') continue;
    for (const [name, version] of Object.entries(map)) {
      dependencies.push({ name, version: String(version), type });
    }
  }

  dependencies.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return { dependencies, totalCount: dependencies.length };
}

export async function getDependencyLicenseReport(workspace: Workspace) {
  const list = await listDependencies(workspace);
  const packages: Array<{ name: string; version: string; license: string; flagged: boolean }> = [];

  for (const dep of list.dependencies) {
    let license = 'UNKNOWN';
    let version = dep.version;
    try {
      const name = validatePackageName(dep.name);
      const pkgPath = join(workspace.root, 'node_modules', ...name.split('/'), 'package.json');
      const rootReal = await realpath(workspace.root);
      const canonicalPath = await realpath(pkgPath);
      const rel = relative(rootReal, canonicalPath);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('Resolved dependency metadata path escapes the workspace.');
      }
      const parsed = JSON.parse(await readFile(canonicalPath, 'utf8')) as { license?: unknown; version?: string };
      if (typeof parsed.version === 'string') version = parsed.version;
      if (typeof parsed.license === 'string') {
        license = parsed.license;
      } else if (parsed.license && typeof parsed.license === 'object' && 'type' in parsed.license) {
        license = String((parsed.license as { type?: unknown }).type ?? 'UNKNOWN');
      }
    } catch {
      // Package not installed locally; keep UNKNOWN
    }
    const flagged = license === 'UNKNOWN' || RESTRICTED_LICENSE_REGEX.test(license);
    packages.push({ name: dep.name, version, license, flagged });
  }

  const flaggedCount = packages.filter((p) => p.flagged).length;
  return {
    packages,
    flaggedCount,
    summary: `Checked ${packages.length} direct dependencies; ${flaggedCount} flagged (unknown or restricted license).`,
  };
}

async function execDependencyCommand(
  context: CommandContext,
  action: string,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
) {
  const res = await runWorkspaceCommand(context, {
    command,
    args,
    cwd,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  return {
    action,
    command: res.command,
    args: res.args,
    exitCode: res.exitCode,
    ok: !res.timedOut && !res.aborted && res.exitCode === 0,
    durationMs: res.durationMs,
    output: combined.slice(0, 24_000),
    truncated: res.stdoutTruncated || res.stderrTruncated || combined.length > 24_000,
  };
}

export async function getDependencyTree(context: CommandContext, input: z.infer<typeof dependencyTreeInputSchema>) {
  const pm = await resolvePackageManager(context.workspace);
  const args = pm === 'yarn'
    ? ['list', `--depth=${input.depth}`]
    : ['ls', '--all', `--depth=${input.depth}`, '--json'];
  return execDependencyCommand(context, 'dependency_tree', pm, args, input.cwd, input.timeoutMs);
}

export async function getDependencyOutdated(
  context: CommandContext,
  input: { cwd?: string | undefined; timeoutMs?: number | undefined } = {},
) {
  const pm = await resolvePackageManager(context.workspace);
  const args = pm === 'npm' ? ['outdated', '--json'] : ['outdated'];
  return execDependencyCommand(context, 'dependency_outdated', pm, args, input.cwd ?? '.', input.timeoutMs);
}

export async function runDependencyAudit(
  context: CommandContext,
  input: { cwd?: string | undefined; timeoutMs?: number | undefined } = {},
) {
  const pm = await resolvePackageManager(context.workspace);
  const args = pm === 'npm' ? ['audit', '--json'] : ['audit'];
  return execDependencyCommand(context, 'dependency_audit', pm, args, input.cwd ?? '.', input.timeoutMs);
}

export async function addDependencies(context: CommandContext, input: z.infer<typeof dependencyAddInputSchema>) {
  const pm = await resolvePackageManager(context.workspace);
  const specs = input.packages.map((p) => {
    const name = validatePackageName(p.name);
    return p.version ? `${name}@${validateVersionRange(p.version)}` : name;
  });
  const flags: string[] = [];
  if (input.ignoreScripts) flags.push(await getIgnoreScriptsFlag(context.workspace, pm));
  if (input.type === 'dev') flags.push(pm === 'npm' ? '--save-dev' : '-D');
  if (input.type === 'optional') flags.push(pm === 'npm' ? '--save-optional' : '-O');

  const args = [pm === 'npm' ? 'install' : 'add', ...flags, ...specs];
  return execDependencyCommand(context, 'dependency_add', pm, args, input.cwd, input.timeoutMs);
}

export async function removeDependencies(context: CommandContext, input: z.infer<typeof dependencyRemoveInputSchema>) {
  const pm = await resolvePackageManager(context.workspace);
  const names = input.packages.map(validatePackageName);
  const scriptFlags = input.ignoreScripts ? [await getIgnoreScriptsFlag(context.workspace, pm)] : [];
  const args = [pm === 'npm' ? 'uninstall' : 'remove', ...scriptFlags, ...names];
  return execDependencyCommand(context, 'dependency_remove', pm, args, input.cwd, input.timeoutMs);
}

export async function updateDependencies(context: CommandContext, input: z.infer<typeof dependencyUpdateInputSchema>) {
  const pm = await resolvePackageManager(context.workspace);
  const names = input.packages.map(validatePackageName);
  const flags: string[] = [];
  if (input.ignoreScripts) flags.push(await getIgnoreScriptsFlag(context.workspace, pm));
  const args = [pm === 'yarn' ? 'upgrade' : 'update', ...flags, ...names];
  return execDependencyCommand(context, 'dependency_update', pm, args, input.cwd, input.timeoutMs);
}
