import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { ApprovalService, approvalFingerprint } from '../core/approval.js';
import { resolveWorkspacePath, type Workspace } from '../core/workspace.js';

const execFileAsync = promisify(execFile);
const MAX_ARGUMENTS = 80;
const MAX_ARGUMENT_LENGTH = 2_000;
const MAX_ARGUMENT_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const HARD_TIMEOUT_MS = 120_000;

const safeCommandName = /^[a-z0-9][a-z0-9._-]*$/i;

export const runCommandInputSchema = z.object({
  command: z.string().trim().min(1).max(64),
  args: z.array(z.string().max(MAX_ARGUMENT_LENGTH)).max(MAX_ARGUMENTS).default([]),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(HARD_TIMEOUT_MS).optional(),
});

export const runTestsInputSchema = z.object({
  runner: z.enum(['npm', 'pytest', 'cargo', 'go', 'dotnet']),
  args: z.array(z.string().max(MAX_ARGUMENT_LENGTH)).max(MAX_ARGUMENTS).default([]),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(HARD_TIMEOUT_MS).optional(),
});

export const commandOutputSchema = z.object({
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  aborted: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
});

export interface CommandContext {
  readonly workspace: Workspace;
  readonly approval: ApprovalService;
  readonly enabled: boolean;
  readonly allowlist: readonly string[];
  readonly denylist: readonly string[];
  readonly maximumTimeoutMs: number;
}

export interface Executable {
  readonly file: string;
  readonly argsPrefix: readonly string[];
}

export function commandBaseName(command: string): string {
  const normalized = command.trim().toLowerCase();
  if (!safeCommandName.test(normalized) || normalized.includes('..') || /[\\/:]/.test(normalized)) {
    throw new Error('command must be a simple executable name, not a path or shell expression.');
  }
  if (/\.(?:cmd|bat|ps1|com)$/i.test(normalized)) {
    throw new Error('Shell script and command-wrapper executables are not supported. Use an approved executable directly.');
  }
  return normalized.replace(/\.exe$/i, '');
}

function validateArgs(args: readonly string[]): void {
  if (args.length > MAX_ARGUMENTS) throw new Error(`A command may have at most ${MAX_ARGUMENTS} arguments.`);
  let totalBytes = 0;
  for (const argument of args) {
    if (argument.includes('\0')) throw new Error('Command arguments cannot contain NUL characters.');
    if (argument.length > MAX_ARGUMENT_LENGTH) throw new Error(`A command argument exceeds ${MAX_ARGUMENT_LENGTH} characters.`);
    totalBytes += Buffer.byteLength(argument, 'utf8');
  }
  if (totalBytes > MAX_ARGUMENT_BYTES) throw new Error(`Combined command arguments exceed ${MAX_ARGUMENT_BYTES} bytes.`);
}

export function assertCommandPolicy(command: string, args: readonly string[], context: CommandContext): void {
  if (!context.enabled) throw new Error('Command execution is disabled by workspace policy. Enable command execution in the Axon configuration to use this capability.');
  if (context.denylist.includes(command) || !context.allowlist.includes(command)) {
    throw new Error(`The executable "${command}" is not permitted by the configured command allowlist/denylist.`);
  }

  if (command === 'git') {
    const subcommand = args[0]?.toLowerCase();
    const deniedGitSubcommands = new Set(['clean', 'reset', 'checkout', 'restore', 'rebase', 'merge', 'push', 'pull', 'fetch', 'clone', 'worktree', 'filter-branch', 'gc', 'prune']);
    if (subcommand && deniedGitSubcommands.has(subcommand)) {
      throw new Error(`git ${subcommand} is blocked by the axon command policy. Use the dedicated read-only Git tools for inspection.`);
    }
    if (subcommand === 'branch' && args.some((arg) => arg === '-D' || arg === '--delete')) {
      throw new Error('Deleting Git branches is blocked by the axon command policy.');
    }
  }
}

export function scrubEnvironment(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const allowed = [
    'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP',
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
    'LANG', 'LC_ALL', 'TERM', 'TMPDIR',
  ];
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) result[key] = value;
  }
  result['GIT_TERMINAL_PROMPT'] = '0';
  result['GIT_PAGER'] = 'cat';
  result['CI'] = '1';
  return result;
}

export async function resolveExecutable(command: string): Promise<Executable> {
  // process.execPath may be Code.exe inside a VS Code/Electron extension host.
  if (command === 'node') return { file: 'node', argsPrefix: [] };
  if (command === 'npm' && process.platform === 'win32') {
    const pathCandidates = (process.env['PATH'] ?? '').split(delimiter)
      .filter(Boolean)
      .map((directory) => join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    const candidates = [
      process.env['npm_execpath'],
      ...pathCandidates,
      // Bun, pnpm and Yarn also set npm_execpath, to their own entry points.
      // Running those with Node would fail or use the wrong package manager.
    ].filter((value): value is string => value !== undefined && /(^|[\\/])npm-cli\.js$/i.test(value));
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.R_OK);
        return { file: 'node', argsPrefix: [candidate] };
      } catch {
        // Try the next trusted npm installation location.
      }
    }
    throw new Error('Could not locate the npm JavaScript CLI. Install npm with Node.js or run it through a supported runtime path.');
  }
  if (command === 'npm' && process.platform !== 'win32') {
    return { file: 'npm', argsPrefix: [] };
  }
  return { file: command, argsPrefix: [] };
}

async function waitForChildClose(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('close', finish);
      resolvePromise();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once('close', finish);
  });
}

export async function terminateProcessTree(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid) {
    child.kill('SIGKILL');
    await waitForChildClose(child, 1_000);
    return;
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5_000,
        env: scrubEnvironment(),
      });
    } catch {
      child.kill('SIGKILL');
    }
    // taskkill can return before Node has emitted `close` and released the
    // child's inherited stdio handles. Wait before callers clean up its cwd.
    await waitForChildClose(child, 5_000);
    return;
  }

  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  await waitForChildClose(child, 1_000);
}

function appendBounded(current: Buffer, incoming: Buffer, maximum: number): { value: Buffer; truncated: boolean } {
  if (current.byteLength >= maximum) return { value: current, truncated: incoming.byteLength > 0 };
  const available = maximum - current.byteLength;
  if (incoming.byteLength <= available) return { value: Buffer.concat([current, incoming]), truncated: false };
  return { value: Buffer.concat([current, incoming.subarray(0, available)]), truncated: true };
}

async function spawnApprovedCommand(
  executable: Executable,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<z.infer<typeof commandOutputSchema>> {
  const startedAt = Date.now();
  const env = scrubEnvironment();
  const child = spawn(executable.file, [...executable.argsPrefix, ...args], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;
  let aborted = false;
  let killPromise: Promise<void> | undefined;

  child.stdout.on('data', (chunk: Buffer | string) => {
    const result = appendBounded(stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_OUTPUT_BYTES);
    stdout = result.value;
    stdoutTruncated ||= result.truncated;
  });
  child.stderr.on('data', (chunk: Buffer | string) => {
    const result = appendBounded(stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_OUTPUT_BYTES);
    stderr = result.value;
    stderrTruncated ||= result.truncated;
  });

  const terminate = (): Promise<void> => {
    killPromise ??= terminateProcessTree(child);
    return killPromise;
  };
  const timer = setTimeout(() => {
    timedOut = true;
    void terminate();
  }, timeoutMs);
  timer.unref();
  const onAbort = (): void => {
    aborted = true;
    void terminate();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  try {
    await new Promise<void>((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('exit', (code, childSignal) => {
        exitCode = code;
        exitSignal = childSignal;
        resolvePromise();
      });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (killPromise) await killPromise;

  return {
    command: executable.file,
    args: [...executable.argsPrefix, ...args],
    cwd,
    exitCode,
    signal: exitSignal,
    timedOut,
    aborted,
    durationMs: Date.now() - startedAt,
    stdout: stdout.toString('utf8'),
    stderr: stderr.toString('utf8'),
    stdoutTruncated,
    stderrTruncated,
  };
}

export async function runWorkspaceCommand(
  context: CommandContext,
  input: z.infer<typeof runCommandInputSchema>,
  signal?: AbortSignal,
) {
  const command = commandBaseName(input.command);
  validateArgs(input.args);
  assertCommandPolicy(command, input.args, context);
  if (signal?.aborted) throw new Error('The MCP request was cancelled before execution.');

  const absoluteCwd = await resolveWorkspacePath(context.workspace, input.cwd, {
    operation: 'read',
    mustExist: true,
  });
  const cwdInfo = await lstat(absoluteCwd);
  if (!cwdInfo.isDirectory()) throw new Error('cwd must resolve to a directory inside the configured workspace.');
  const rootInfo = await lstat(context.workspace.root);

  const timeoutMs = Math.min(input.timeoutMs ?? context.maximumTimeoutMs ?? DEFAULT_TIMEOUT_MS, context.maximumTimeoutMs, HARD_TIMEOUT_MS);
  const executable = await resolveExecutable(command);
  const fingerprint = approvalFingerprint({
    command,
    args: input.args,
    cwd: input.cwd,
    timeoutMs,
  });
  const display = [command, ...input.args].map((part) => JSON.stringify(part)).join(' ');
  const grant = await context.approval.request({
    action: 'run_command',
    summary: `Execute ${display} in ${input.cwd} (maximum ${timeoutMs} ms).`,
    paths: [input.cwd],
    undoable: false,
    warning: 'Commands can execute project code and may change files or access resources using the operating-system account. Shells and command wrappers are blocked; the executable and exact arguments are shown here for approval.',
  }, fingerprint);
  // Approval can take time; ensure the approved working directory and workspace
  // root still identify the same filesystem objects before spawning anything.
  const approvedCwd = await resolveWorkspacePath(context.workspace, input.cwd, {
    operation: 'read',
    mustExist: true,
  });
  const [approvedRootInfo, approvedCwdInfo] = await Promise.all([
    lstat(context.workspace.root),
    lstat(approvedCwd),
  ]);
  if (
    !approvedCwdInfo.isDirectory()
    || approvedCwd !== absoluteCwd
    || approvedRootInfo.dev !== rootInfo.dev
    || approvedRootInfo.ino !== rootInfo.ino
    || approvedCwdInfo.dev !== cwdInfo.dev
    || approvedCwdInfo.ino !== cwdInfo.ino
  ) {
    throw new Error('Command working directory changed while awaiting approval. Review and approve the operation again.');
  }
  grant.consume(fingerprint);

  return spawnApprovedCommand(executable, input.args, approvedCwd, timeoutMs, signal);
}

export async function runWorkspaceTests(
  context: CommandContext,
  input: z.infer<typeof runTestsInputSchema>,
  signal?: AbortSignal,
) {
  const argsByRunner: Record<typeof input.runner, string[]> = {
    npm: ['test', ...input.args],
    pytest: input.args.length > 0 ? input.args : ['-q'],
    cargo: ['test', ...input.args],
    go: ['test', './...', ...input.args],
    dotnet: ['test', ...input.args],
  };
  return runWorkspaceCommand(context, {
    command: input.runner,
    args: argsByRunner[input.runner],
    cwd: input.cwd,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  }, signal);
}