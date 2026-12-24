import { z } from 'zod';
import { runWorkspaceCommand, type CommandContext } from './commands.js';
import { listProjectScripts, readPackageJson } from './project-intel.js';

export const projectScriptRunInputSchema = z.object({
  script: z.string().trim().min(1).max(64).optional(),
  args: z.array(z.string().max(500)).max(20).default([]),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const projectTestFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const projectLintInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).max(50).default([]),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const projectFormatInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(1024)).max(50).default([]),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const projectAnalyzeFailureInputSchema = z.object({
  command: z.string().trim().max(200).default(''),
  exitCode: z.number().int().nullable().default(1),
  stdout: z.string().max(100_000).default(''),
  stderr: z.string().max(100_000).default(''),
});

export const workspaceVerifyChangesInputSchema = z.object({
  steps: z.array(z.enum(['typecheck', 'lint', 'format_check', 'test', 'build'])).min(1).max(5).default(['typecheck', 'lint', 'test']),
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const projectBuildReportOutputSchema = z.object({
  action: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  aborted: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  ok: z.boolean(),
  diagnostics: z.array(z.object({
    file: z.string().nullable(),
    line: z.number().int().nullable(),
    severity: z.enum(['error', 'warning', 'info']),
    message: z.string(),
  })),
  excerpt: z.string(),
  truncated: z.boolean(),
});

export const projectAnalyzeFailureOutputSchema = z.object({
  likelyCauses: z.array(z.string()),
  locations: z.array(z.object({
    file: z.string(),
    line: z.number().int().nullable(),
    message: z.string(),
  })),
  summary: z.string(),
});

export const workspaceVerifyChangesOutputSchema = z.object({
  allPassed: z.boolean(),
  steps: z.array(z.object({
    step: z.string(),
    status: z.enum(['passed', 'failed', 'skipped']),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().nonnegative(),
    summary: z.string(),
  })),
});

function parseDiagnostics(text: string): Array<{ file: string | null; line: number | null; severity: 'error' | 'warning' | 'info'; message: string }> {
  const results: Array<{ file: string | null; line: number | null; severity: 'error' | 'warning' | 'info'; message: string }> = [];
  const lines = text.split(/\r?\n/);

  for (const raw of lines) {
    if (results.length >= 60) break;
    const line = raw.trim();
    if (!line) continue;

    // TypeScript format: src/foo.ts:12:5 - error TS2339: ...
    const tsMatch = /^([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?\s*-\s*(error|warning)\s+(TS\d+:\s*.+)$/.exec(line);
    if (tsMatch) {
      results.push({
        file: tsMatch[1] ?? null,
        line: Number.parseInt(tsMatch[2] ?? '0', 10) || null,
        severity: tsMatch[3] === 'warning' ? 'warning' : 'error',
        message: tsMatch[4] ?? line,
      });
      continue;
    }

    // Generic file:line error/warning
    const genMatch = /^([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?[:\s]+(.+)$/.exec(line);
    if (genMatch && /\b(?:error|fail|warning|TS\d+|SyntaxError|TypeError|ReferenceError)\b/i.test(line)) {
      results.push({
        file: genMatch[1] ?? null,
        line: Number.parseInt(genMatch[2] ?? '0', 10) || null,
        severity: /warning/i.test(line) ? 'warning' : 'error',
        message: (genMatch[3] ?? line).slice(0, 240),
      });
      continue;
    }

    if (/\b(?:error|ERR!|AssertionError|FAILED|SyntaxError|TypeError)\b/.test(line)) {
      results.push({ file: null, line: null, severity: 'error', message: line.slice(0, 240) });
    }
  }

  return results;
}

async function resolvePackageManager(context: CommandContext): Promise<string> {
  const info = await listProjectScripts(context.workspace);
  if (info.packageManager === 'pnpm' || info.packageManager === 'yarn' || info.packageManager === 'bun') {
    return info.packageManager;
  }
  return 'npm';
}

async function resolveScriptName(
  context: CommandContext,
  category: string,
  preferred: string[],
  explicit?: string,
): Promise<string | null> {
  const pkg = await readPackageJson(context.workspace);
  const scripts = pkg?.scripts ?? {};
  if (explicit) {
    if (!(explicit in scripts)) {
      throw new Error(`Script "${explicit}" was not found in package.json.`);
    }
    return explicit;
  }
  for (const name of preferred) {
    if (name in scripts) return name;
  }
  const info = await listProjectScripts(context.workspace);
  const matched = info.scripts.find((s) => s.category === category);
  return matched?.name ?? null;
}

async function runProjectScript(
  context: CommandContext,
  action: string,
  scriptName: string,
  extraArgs: string[],
  cwd: string,
  timeoutMs?: number,
) {
  const pm = await resolvePackageManager(context);
  const args = pm === 'yarn'
    ? [scriptName, ...extraArgs]
    : ['run', scriptName, ...(extraArgs.length > 0 ? ['--', ...extraArgs] : [])];
  const res = await runWorkspaceCommand(context, {
    command: pm,
    args,
    cwd,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const excerpt = combined.slice(0, 12_000);
  return {
    action,
    command: res.command,
    args: res.args,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
    ok: !res.timedOut && !res.aborted && res.exitCode === 0,
    diagnostics: parseDiagnostics(combined),
    excerpt,
    truncated: res.stdoutTruncated || res.stderrTruncated || combined.length > 12_000,
  };
}

export async function runProjectBuild(context: CommandContext, input: z.infer<typeof projectScriptRunInputSchema>) {
  const script = await resolveScriptName(context, 'build', ['build', 'compile'], input.script);
  if (!script) throw new Error('No build script found in package.json.');
  return runProjectScript(context, 'project_build', script, input.args, input.cwd, input.timeoutMs);
}

export async function runProjectTest(context: CommandContext, input: z.infer<typeof projectScriptRunInputSchema>) {
  const script = await resolveScriptName(context, 'test', ['test'], input.script);
  if (!script) throw new Error('No test script found in package.json.');
  return runProjectScript(context, 'project_test', script, input.args, input.cwd, input.timeoutMs);
}

export async function runProjectTestFile(context: CommandContext, input: z.infer<typeof projectTestFileInputSchema>) {
  if (input.path.startsWith('-') || input.path.includes('\0')) {
    throw new Error('Invalid test file path.');
  }
  const pkg = await readPackageJson(context.workspace);
  const allDeps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  let command = 'node';
  let args: string[];

  if ('vitest' in allDeps) {
    command = 'npm';
    args = ['exec', '--no', '--', 'vitest', 'run', input.path];
  } else if ('jest' in allDeps) {
    command = 'npm';
    args = ['exec', '--no', '--', 'jest', input.path];
  } else if ('tsx' in allDeps) {
    command = 'npm';
    args = ['exec', '--no', '--', 'tsx', '--test', input.path];
  } else {
    args = ['--test', input.path];
  }

  const res = await runWorkspaceCommand(context, {
    command,
    args,
    cwd: input.cwd,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  return {
    action: 'project_test_file',
    command: res.command,
    args: res.args,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
    ok: !res.timedOut && !res.aborted && res.exitCode === 0,
    diagnostics: parseDiagnostics(combined),
    excerpt: combined.slice(0, 12_000),
    truncated: res.stdoutTruncated || res.stderrTruncated || combined.length > 12_000,
  };
}

export async function runProjectLint(context: CommandContext, input: z.infer<typeof projectLintInputSchema>) {
  const script = await resolveScriptName(context, 'lint', ['lint'], undefined);
  if (!script) throw new Error('No lint script found in package.json.');
  return runProjectScript(context, 'project_lint', script, input.paths, input.cwd, input.timeoutMs);
}

export async function runProjectFormatCheck(context: CommandContext, input: z.infer<typeof projectFormatInputSchema>) {
  const script = await resolveScriptName(context, 'format_check', ['format:check', 'fmt:check'], undefined);
  if (!script) throw new Error('No format check script found in package.json.');
  return runProjectScript(context, 'project_format_check', script, input.paths, input.cwd, input.timeoutMs);
}

export async function runProjectFormat(context: CommandContext, input: z.infer<typeof projectFormatInputSchema>) {
  const script = await resolveScriptName(context, 'format', ['format', 'fmt'], undefined);
  if (!script) throw new Error('No format script found in package.json.');
  return runProjectScript(context, 'project_format', script, input.paths, input.cwd, input.timeoutMs);
}

export async function runProjectTypecheck(context: CommandContext, input: z.infer<typeof projectScriptRunInputSchema>) {
  const script = await resolveScriptName(context, 'typecheck', ['typecheck', 'tc', 'check:types'], input.script);
  if (!script) throw new Error('No typecheck script found in package.json.');
  return runProjectScript(context, 'project_typecheck', script, input.args, input.cwd, input.timeoutMs);
}

export async function runProjectCoverage(context: CommandContext, input: z.infer<typeof projectScriptRunInputSchema>) {
  const script = await resolveScriptName(context, 'coverage', ['coverage', 'test:coverage'], input.script);
  if (!script) throw new Error('No coverage script found in package.json.');
  return runProjectScript(context, 'project_coverage', script, input.args, input.cwd, input.timeoutMs);
}

export async function runProjectBuildReport(context: CommandContext, input: z.infer<typeof projectScriptRunInputSchema>) {
  return runProjectBuild(context, input);
}

export function analyzeProjectFailure(input: z.infer<typeof projectAnalyzeFailureInputSchema>) {
  const combined = `${input.stdout}\n${input.stderr}`;
  const diagnostics = parseDiagnostics(combined);
  const likelyCauses: string[] = [];

  if (/TS\d{4}/.test(combined)) likelyCauses.push('TypeScript compilation or type error.');
  if (/Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError/.test(combined)) likelyCauses.push('Missing module or unresolved import path.');
  if (/SyntaxError|Unexpected token/.test(combined)) likelyCauses.push('Syntax error in source code or configuration.');
  if (/AssertionError|Expected values to be strictly equal/.test(combined)) likelyCauses.push('Test assertion failed.');
  if (/ENOENT|no such file or directory/i.test(combined)) likelyCauses.push('Referenced file or executable was not found.');
  if (/EACCES|permission denied/i.test(combined)) likelyCauses.push('File or command permission error.');
  if (/timed? ?out|ETIMEDOUT/i.test(combined)) likelyCauses.push('Operation timed out.');
  if (likelyCauses.length === 0 && input.exitCode !== 0) {
    likelyCauses.push('Command exited with a non-zero status; inspect the excerpted diagnostics for details.');
  }

  const locations = diagnostics
    .filter((d): d is { file: string; line: number | null; severity: 'error' | 'warning' | 'info'; message: string } => d.file !== null)
    .slice(0, 20)
    .map((d) => ({ file: d.file, line: d.line, message: d.message }));

  const label = input.command ? `"${input.command}"` : 'Process';
  const summary = input.exitCode === 0
    ? `${label} succeeded (exit code 0).`
    : `${label} failed (exit code ${input.exitCode ?? 'unknown'}) with ${diagnostics.length} diagnostic(s).`;

  return { likelyCauses, locations, summary };
}

export async function verifyWorkspaceChanges(
  context: CommandContext,
  input: z.infer<typeof workspaceVerifyChangesInputSchema>,
) {
  const steps: Array<{
    step: string;
    status: 'passed' | 'failed' | 'skipped';
    exitCode: number | null;
    durationMs: number;
    summary: string;
  }> = [];

  for (const step of input.steps) {
    let script: string | null = null;
    if (step === 'typecheck') script = await resolveScriptName(context, 'typecheck', ['typecheck', 'tc']);
    if (step === 'lint') script = await resolveScriptName(context, 'lint', ['lint']);
    if (step === 'format_check') script = await resolveScriptName(context, 'format_check', ['format:check', 'fmt:check']);
    if (step === 'test') script = await resolveScriptName(context, 'test', ['test']);
    if (step === 'build') script = await resolveScriptName(context, 'build', ['build', 'compile']);

    if (!script) {
      steps.push({ step, status: 'skipped', exitCode: null, durationMs: 0, summary: `No ${step} script found in package.json.` });
      continue;
    }

    const report = await runProjectScript(context, `verify:${step}`, script, [], input.cwd, input.timeoutMs);
    steps.push({
      step,
      status: report.ok ? 'passed' : 'failed',
      exitCode: report.exitCode,
      durationMs: report.durationMs,
      summary: report.ok
        ? `${script} passed in ${report.durationMs} ms.`
        : `${script} failed (exit ${report.exitCode ?? 'unknown'}) with ${report.diagnostics.length} diagnostic(s).`,
    });
  }

  return {
    allPassed: steps.length > 0 && steps.every((s) => s.status === 'passed'),
    steps,
  };
}
