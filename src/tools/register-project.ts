import type { McpServer } from '@modelcontextprotocol/server';
import { WorkspaceError } from '../core/errors.js';
import type { Workspace } from '../core/workspace.js';
import type { CommandContext } from './commands.js';
import {
  detectProjectTooling,
  estimateProjectChangeImpact,
  findProjectCallers,
  findProjectImplementations,
  getProjectConfigSummary,
  getProjectDependencyGraph,
  getProjectEntryPoints,
  getProjectMap,
  listProjectScripts,
  projectChangeImpactInputSchema,
  projectChangeImpactOutputSchema,
  projectConfigSummaryOutputSchema,
  projectDependencyGraphInputSchema,
  projectDependencyGraphOutputSchema,
  projectDetectToolingOutputSchema,
  projectEntryPointsOutputSchema,
  projectFindCallersInputSchema,
  projectFindImplementationsInputSchema,
  projectListScriptsOutputSchema,
  projectMapInputSchema,
  projectMapOutputSchema,
  projectReferencesOutputSchema,
  projectSymbolSearchInputSchema,
  projectSymbolSearchOutputSchema,
  searchProjectSymbols,
} from './project-intel.js';
import {
  analyzeProjectFailure,
  projectAnalyzeFailureInputSchema,
  projectAnalyzeFailureOutputSchema,
  projectBuildReportOutputSchema,
  projectFormatInputSchema,
  projectLintInputSchema,
  projectScriptRunInputSchema,
  projectTestFileInputSchema,
  runProjectBuild,
  runProjectBuildReport,
  runProjectCoverage,
  runProjectFormat,
  runProjectFormatCheck,
  runProjectLint,
  runProjectTest,
  runProjectTestFile,
  runProjectTypecheck,
  verifyWorkspaceChanges,
  workspaceVerifyChangesInputSchema,
  workspaceVerifyChangesOutputSchema,
} from './project-runner.js';
import {
  prepareWorkspaceCommit,
  reviewWorkspaceChanges,
  workspacePrepareCommitOutputSchema,
  workspaceReviewChangesOutputSchema,
} from './workspace-workflows.js';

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
      : 'An unexpected project tool error occurred.';
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

function formatBuildReport(report: {
  action: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  diagnostics: Array<{ file: string | null; line: number | null; severity: string; message: string }>;
  excerpt: string;
}): string {
  const header = `${report.action}: ${report.ok ? 'PASSED' : 'FAILED'} (exit ${report.exitCode ?? 'unknown'}, ${report.durationMs} ms, ${report.diagnostics.length} diagnostic(s))`;
  return report.excerpt ? `${header}\n${report.excerpt}` : header;
}

export function registerProjectReadTools(server: McpServer, workspace: Workspace): void {


  server.registerTool(
    'project_map',
    {
      title: 'Map project structure',
      description: 'Build a bounded high-level map of directories, file counts, and key configuration/manifest files.',
      inputSchema: projectMapInputSchema,
      outputSchema: projectMapOutputSchema,
      annotations: {
        title: 'Map project structure',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getProjectMap(workspace, input);
        const dirs = output.directories.slice(0, 40).map((d) => `${d.path} (${d.fileCount})`).join('\n');
        return successResult(output, `Scanned ${output.totalFilesScanned} file(s).\nKey files: ${output.keyFiles.join(', ') || 'none'}\nDirectories:\n${dirs}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_dependency_graph',
    {
      title: 'Analyze project dependency graph',
      description: 'Extract internal relative imports and external package names using bounded static analysis (heuristic).',
      inputSchema: projectDependencyGraphInputSchema,
      outputSchema: projectDependencyGraphOutputSchema,
      annotations: {
        title: 'Analyze project dependency graph',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getProjectDependencyGraph(workspace, input);
        return successResult(output, `Scanned ${output.scannedFiles} file(s): ${output.internalEdges.length} internal edge(s), ${output.externalPackages.length} external package(s) [static-heuristic].`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_symbol_search',
    {
      title: 'Search project symbols',
      description: 'Search functions, classes, interfaces, types, and constants across workspace source files using bounded static analysis (heuristic).',
      inputSchema: projectSymbolSearchInputSchema,
      outputSchema: projectSymbolSearchOutputSchema,
      annotations: {
        title: 'Search project symbols',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await searchProjectSymbols(workspace, input);
        const text = output.symbols.map((s) => `${s.kind} ${s.name} — ${s.path}:${s.line}${s.exported ? ' (exported)' : ''}`).join('\n') || 'No matching symbols found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_find_callers',
    {
      title: 'Find symbol callers',
      description: 'Find likely call sites for a function or method using bounded static analysis (heuristic; prefer LSP references when available).',
      inputSchema: projectFindCallersInputSchema,
      outputSchema: projectReferencesOutputSchema,
      annotations: {
        title: 'Find symbol callers',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await findProjectCallers(workspace, input);
        const text = output.matches.map((m) => `${m.path}:${m.line}: ${m.snippet}`).join('\n') || 'No caller matches found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_find_implementations',
    {
      title: 'Find symbol implementations',
      description: 'Find classes/types implementing or extending a symbol using bounded static analysis (heuristic).',
      inputSchema: projectFindImplementationsInputSchema,
      outputSchema: projectReferencesOutputSchema,
      annotations: {
        title: 'Find symbol implementations',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await findProjectImplementations(workspace, input);
        const text = output.matches.map((m) => `${m.path}:${m.line}: ${m.snippet}`).join('\n') || 'No implementation matches found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_entry_points',
    {
      title: 'Detect project entry points',
      description: 'Identify application, library, CLI, and test entry points from package manifests and repository conventions.',
      inputSchema: undefined,
      outputSchema: projectEntryPointsOutputSchema,
      annotations: {
        title: 'Detect project entry points',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await getProjectEntryPoints(workspace);
        const text = output.entryPoints.map((e) => `[${e.kind}] ${e.path} (${e.source})`).join('\n') || 'No entry points detected.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_config_summary',
    {
      title: 'Summarize project configuration',
      description: 'Summarize package.json, tsconfig, linter configs, and scripts with secret patterns redacted.',
      inputSchema: undefined,
      outputSchema: projectConfigSummaryOutputSchema,
      annotations: {
        title: 'Summarize project configuration',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await getProjectConfigSummary(workspace);
        const text = output.configs.map((c) => `${c.file}: ${c.summary}`).join('\n') || 'No config files found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_change_impact',
    {
      title: 'Estimate change impact',
      description: 'Estimate direct dependents, related test files, and suggested verification checks for changed paths (or current git_status).',
      inputSchema: projectChangeImpactInputSchema,
      outputSchema: projectChangeImpactOutputSchema,
      annotations: {
        title: 'Estimate change impact',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await estimateProjectChangeImpact(workspace, input);
        return successResult(
          output,
          `Changed: ${output.changedPaths.length}, dependents: ${output.directDependents.length}, tests: ${output.relatedTests.length}, suggested checks: ${output.suggestedChecks.join(', ') || 'none'} [static-heuristic].`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_detect_tooling',
    {
      title: 'Detect project tooling',
      description: 'Detect languages, package manager, frameworks, build tools, test runners, linters, formatters, and type checkers.',
      inputSchema: undefined,
      outputSchema: projectDetectToolingOutputSchema,
      annotations: {
        title: 'Detect project tooling',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await detectProjectTooling(workspace);
        return successResult(
          output,
          `Languages: ${output.languages.join(', ') || 'unknown'}\nPM: ${output.packageManager ?? 'unknown'}\nBuild: ${output.buildTools.join(', ') || 'none'}\nTest: ${output.testRunners.join(', ') || 'none'}\nLint: ${output.linters.join(', ') || 'none'}\nTypecheck: ${output.typeCheckers.join(', ') || 'none'}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_list_scripts',
    {
      title: 'List project scripts',
      description: 'List package.json scripts categorized by purpose (build, test, lint, format, typecheck, coverage, run).',
      inputSchema: undefined,
      outputSchema: projectListScriptsOutputSchema,
      annotations: {
        title: 'List project scripts',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await listProjectScripts(workspace);
        const text = output.scripts.map((s) => `[${s.category}] ${s.name}: ${s.command}`).join('\n') || 'No scripts found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_analyze_failure',
    {
      title: 'Analyze build or test failure',
      description: 'Analyze stdout, stderr, and exit code from a failed command to identify likely causes and source locations.',
      inputSchema: projectAnalyzeFailureInputSchema,
      outputSchema: projectAnalyzeFailureOutputSchema,
      annotations: {
        title: 'Analyze build or test failure',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = analyzeProjectFailure(input);
        return successResult(output, `${output.summary}\nCauses: ${output.likelyCauses.join(' ')}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_review_changes',
    {
      title: 'Review workspace changes',
      description: 'Inspect staged and unstaged changes for conflict markers, redacted secret patterns, debug logs, TODOs, and missing tests.',
      inputSchema: undefined,
      outputSchema: workspaceReviewChangesOutputSchema,
      annotations: {
        title: 'Review workspace changes',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await reviewWorkspaceChanges(workspace);
        return successResult(
          output,
          `Branch ${output.branch}: ${output.changedCount} changed path(s), ${output.findings.length} finding(s), suggested checks: ${output.suggestedChecks.join(', ') || 'none'}.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_prepare_commit',
    {
      title: 'Prepare commit summary',
      description: 'Inspect current changes and recommend a focused staging set, checks, and commit message. Does NOT stage or commit.',
      inputSchema: undefined,
      outputSchema: workspacePrepareCommitOutputSchema,
      annotations: {
        title: 'Prepare commit summary',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await prepareWorkspaceCommit(workspace);
        return successResult(
          output,
          `Suggested message: ${output.suggestedCommitMessage || '(no changes)'}\nStage: ${output.recommendedStagePaths.join(', ') || '(none)'}\n${output.note}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

export function registerProjectRunnerTools(server: McpServer, context: CommandContext): void {


  server.registerTool(
    'project_build',
    {
      title: 'Run project build',
      description: 'Run the detected build script using approved project tooling. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectScriptRunInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run project build',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectBuild(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_test',
    {
      title: 'Run project tests',
      description: 'Run the detected test script using approved project tooling. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectScriptRunInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run project tests',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectTest(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_test_file',
    {
      title: 'Run a single test file',
      description: 'Run tests for a specified file using detected project tooling (vitest, jest, tsx --test, or node --test). Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectTestFileInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run a single test file',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectTestFile(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_lint',
    {
      title: 'Run project linter',
      description: 'Run the detected lint script for the project or selected paths. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectLintInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run project linter',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectLint(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_format_check',
    {
      title: 'Check project formatting',
      description: 'Run the detected format-check script without modifying files. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectFormatInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Check project formatting',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectFormatCheck(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_format',
    {
      title: 'Format project files',
      description: 'Run the detected format script to modify files in place. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectFormatInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Format project files',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectFormat(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_typecheck',
    {
      title: 'Run project type checker',
      description: 'Run the detected typecheck script (e.g. tsc --noEmit). Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectScriptRunInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run project type checker',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectTypecheck(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_coverage',
    {
      title: 'Run project test coverage',
      description: 'Run the detected coverage script. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectScriptRunInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run project test coverage',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectCoverage(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'project_build_report',
    {
      title: 'Run build and return structured report',
      description: 'Run the project build script and return structured diagnostics, duration, and excerpted output. Requires ENABLE_EXEC=true and local owner approval.',
      inputSchema: projectScriptRunInputSchema,
      outputSchema: projectBuildReportOutputSchema,
      annotations: {
        title: 'Run build and return structured report',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const report = await runProjectBuildReport(context, input);
        return successResult(report, formatBuildReport(report));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_verify_changes',
    {
      title: 'Verify workspace changes',
      description: 'Run a configurable sequence of verification checks (typecheck, lint, format_check, test, build) and summarize pass/fail/skipped results. Requires ENABLE_EXEC=true and local owner approval for each step.',
      inputSchema: workspaceVerifyChangesInputSchema,
      outputSchema: workspaceVerifyChangesOutputSchema,
      annotations: {
        title: 'Verify workspace changes',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const output = await verifyWorkspaceChanges(context, input);
        const lines = output.steps.map((s) => `[${s.status.toUpperCase()}] ${s.step}: ${s.summary}`).join('\n');
        return successResult(output, `Verification ${output.allPassed ? 'PASSED' : 'FAILED'}:\n${lines}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
