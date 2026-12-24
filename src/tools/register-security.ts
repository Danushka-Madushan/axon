import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { WorkspaceError } from '../core/errors.js';
import type { Workspace } from '../core/workspace.js';
import type { CommandContext } from './commands.js';
import {
  addDependencies,
  dependencyAddInputSchema,
  dependencyCommandOutputSchema,
  dependencyLicenseReportOutputSchema,
  dependencyListOutputSchema,
  dependencyRemoveInputSchema,
  dependencyTreeInputSchema,
  dependencyUpdateInputSchema,
  getDependencyLicenseReport,
  getDependencyOutdated,
  getDependencyTree,
  listDependencies,
  removeDependencies,
  runDependencyAudit,
  updateDependencies,
} from './dependencies.js';
import { projectAnalyzeFailureInputSchema } from './project-runner.js';
import {
  debugWorkspaceFailure,
  runSecurityScan,
  runSecuritySecretScan,
  securityScanInputSchema,
  securityScanOutputSchema,
  securitySecretScanInputSchema,
  workspaceDebugFailureOutputSchema,
} from './security.js';

const cwdTimeoutSchema = z.object({
  cwd: z.string().trim().default('.'),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

function successResult<T extends Record<string, unknown>>(structuredContent: T, text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent,
  };
}

function errorResult(error: unknown) {
  const message = error instanceof WorkspaceError
    ? error.message
    : error instanceof Error
      ? error.message
      : 'An unexpected security/dependency tool error occurred.';
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

function formatDepResult(res: { action: string; ok: boolean; exitCode: number | null; durationMs: number; output: string }): string {
  const header = `${res.action}: ${res.ok ? 'OK' : 'FAILED'} (exit ${res.exitCode ?? 'unknown'}, ${res.durationMs} ms)`;
  return res.output ? `${header}\n${res.output}` : header;
}

export function registerSecurityReadTools(server: McpServer, workspace: Workspace): void {
  const ro = (title: string) => ({
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  server.registerTool(
    'dependency_list',
    {
      title: 'List direct dependencies',
      description: 'List direct dependencies, devDependencies, peerDependencies, and optionalDependencies from package.json.',
      inputSchema: undefined,
      outputSchema: dependencyListOutputSchema,
      annotations: ro('List direct dependencies'),
    },
    async () => {
      try {
        const output = await listDependencies(workspace);
        const text = output.dependencies.map((d) => `[${d.type}] ${d.name}@${d.version}`).join('\n') || 'No dependencies declared.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_license_report',
    {
      title: 'Report dependency licenses',
      description: 'Inspect licenses for direct dependencies from local node_modules metadata and flag unknown or restricted/copyleft licenses.',
      inputSchema: undefined,
      outputSchema: dependencyLicenseReportOutputSchema,
      annotations: ro('Report dependency licenses'),
    },
    async () => {
      try {
        const output = await getDependencyLicenseReport(workspace);
        const flagged = output.packages.filter((p) => p.flagged).map((p) => `${p.name}@${p.version} (${p.license})`).join('\n');
        return successResult(output, flagged ? `${output.summary}\nFlagged:\n${flagged}` : output.summary);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'security_scan',
    {
      title: 'Run static security scan',
      description: 'Scan eligible workspace source files for common static security issues (eval, shell exec, raw HTML sinks, disabled TLS verification, weak hashes, URL credentials).',
      inputSchema: securityScanInputSchema,
      outputSchema: securityScanOutputSchema,
      annotations: ro('Run static security scan'),
    },
    async (input) => {
      try {
        const output = await runSecurityScan(workspace, input);
        const text = output.findings.map((f) => `[${f.severity.toUpperCase()}] ${f.ruleId} ${f.path}:${f.line} — ${f.message}`).join('\n') || `Scanned ${output.scannedFiles} file(s); no findings.`;
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'security_secret_scan',
    {
      title: 'Scan workspace for secrets',
      description: 'Scan eligible workspace files for likely hardcoded secrets/tokens. Findings are always redacted and never expose complete secret values.',
      inputSchema: securitySecretScanInputSchema,
      outputSchema: securityScanOutputSchema,
      annotations: ro('Scan workspace for secrets'),
    },
    async (input) => {
      try {
        const output = await runSecuritySecretScan(workspace, input);
        const text = output.findings.map((f) => `[${f.severity.toUpperCase()}] ${f.ruleId} ${f.path}:${f.line} — ${f.redactedPreview}`).join('\n') || `Scanned ${output.scannedFiles} file(s); no secret patterns found.`;
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_debug_failure',
    {
      title: 'Debug a failed command or build',
      description: 'Correlate a failed command output with likely causes, source locations, current Git dirty files, and recent commits.',
      inputSchema: projectAnalyzeFailureInputSchema,
      outputSchema: workspaceDebugFailureOutputSchema,
      annotations: ro('Debug a failed command or build'),
    },
    async (input) => {
      try {
        const output = await debugWorkspaceFailure(workspace, input);
        return successResult(output, `${output.summary}\nBranch: ${output.branch}, dirty: ${output.dirtyFiles.length}\nCauses: ${output.likelyCauses.join(' ')}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

export function registerDependencyExecTools(server: McpServer, context: CommandContext): void {
  const execMeta = (title: string, destructive = false, openWorld = true) => ({
    title,
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: false,
    openWorldHint: openWorld,
  });

  server.registerTool(
    'dependency_tree',
    {
      title: 'Inspect resolved dependency tree',
      description: 'Run the project package manager to inspect the resolved dependency tree up to a bounded depth. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: dependencyTreeInputSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Inspect resolved dependency tree', false, false),
    },
    async (input) => {
      try {
        const output = await getDependencyTree(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_outdated',
    {
      title: 'Check outdated dependencies',
      description: 'Check for outdated packages using the detected package manager. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: cwdTimeoutSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Check outdated dependencies', false, true),
    },
    async (input) => {
      try {
        const output = await getDependencyOutdated(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_audit',
    {
      title: 'Run dependency vulnerability audit',
      description: 'Run the detected package manager vulnerability audit and return bounded output. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: cwdTimeoutSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Run dependency vulnerability audit', false, true),
    },
    async (input) => {
      try {
        const output = await runDependencyAudit(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_add',
    {
      title: 'Add project dependencies',
      description: 'Add explicit package(s) with validated names/versions and --ignore-scripts enabled by default. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: dependencyAddInputSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Add project dependencies', true, true),
    },
    async (input) => {
      try {
        const output = await addDependencies(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_remove',
    {
      title: 'Remove project dependencies',
      description: 'Remove explicit package(s) and update manifest/lockfile. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: dependencyRemoveInputSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Remove project dependencies', true, false),
    },
    async (input) => {
      try {
        const output = await removeDependencies(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'dependency_update',
    {
      title: 'Update project dependencies',
      description: 'Update selected dependencies (or all compatible updates) with --ignore-scripts enabled by default. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: dependencyUpdateInputSchema,
      outputSchema: dependencyCommandOutputSchema,
      annotations: execMeta('Update project dependencies', true, true),
    },
    async (input) => {
      try {
        const output = await updateDependencies(context, input);
        return successResult(output, formatDepResult(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
