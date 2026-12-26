import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { McpServer } from '@modelcontextprotocol/server';
import { ApprovalService } from '../../src/core/approval.js';
import { ProjectContextStore } from '../../src/core/project-context.js';
import { UndoJournal } from '../../src/core/journal.js';
import { createWorkspace } from '../../src/core/workspace.js';
import type { GitEngineContext } from '../../src/tools/git-common.js';
import type { MutationContext } from '../../src/tools/mutations.js';
import { ProcessManager } from '../../src/tools/processes.js';
import type { CommandContext } from '../../src/tools/commands.js';
import {
  registerProjectContextTools,
  registerWorkspaceCommandTools,
  registerWorkspaceMutationTools,
  registerWorkspaceProcessTools,
  registerWorkspaceReadTools,
} from '../../src/tools/register.js';
import { registerGitMutationTools, registerGitReadTools } from '../../src/tools/register-git.js';
import { registerAdvancedMutationTools, registerAdvancedReadTools } from '../../src/tools/register-advanced.js';
import { registerProjectReadTools, registerProjectRunnerTools } from '../../src/tools/register-project.js';
import { registerDependencyExecTools, registerSecurityReadTools } from '../../src/tools/register-security.js';

type ToolResponse = {
  content?: Array<{ type?: unknown; text?: unknown }>;
  isError?: boolean;
  structuredContent?: unknown;
};
type ToolHandler = (input: unknown) => unknown;
type RegisteredTool = { handler: ToolHandler; config: Record<string, unknown> };

const registeredTools = new Map<string, RegisteredTool>();
const toolNamesToExercise = [
  // Previously referenced in test files; also invoke the actual handlers here (22)
  'run_command',
  'run_tests',
  'start_process',
  'read_process_output',
  'send_process_input',
  'stop_process',
  'list_processes',
  'read_terminal',
  'list_local_servers',
  'http_request',
  'get_project_context',
  'update_project_context',
  'write_file',
  'edit_file',
  'delete_file',
  'undo_edit',
  'create_file',
  'create_directory',
  'list_files',
  'read_file',
  'git_commit',
  'project_typecheck',

  // Advanced Git and workspace lifecycle (22)
  'git_tag_list',
  'git_worktree_list',
  'git_submodule_status',
  'git_repo_check',
  'git_repo_summary',
  'workspace_prepare_pr',
  'workspace_checkpoint_list',
  'workspace_checkpoint_compare',
  'workspace_release_check',
  'git_tag_create',
  'git_tag_delete',
  'git_tag_push',
  'git_worktree_create',
  'git_worktree_remove',
  'git_submodule_update',
  'git_bisect_start',
  'git_bisect_step',
  'git_bisect_finish',
  'workspace_create_feature_branch',
  'workspace_sync_branch',
  'workspace_checkpoint_create',
  'workspace_checkpoint_restore',

  // Git inspection and operations (42)
  'git_remote_list',
  'git_remote_info',
  'git_stash_list',
  'git_diff_file',
  'git_diff_branch',
  'git_diff_commit',
  'git_diff_staged',
  'git_log_search',
  'git_file_history',
  'git_blame',
  'git_commit_details',
  'git_range_diff',
  'git_show_file',
  'git_conflict_status',
  'git_conflict_read',
  'git_clean_preview',
  'git_stage',
  'git_unstage',
  'git_branch_create',
  'git_branch_switch',
  'git_branch_delete',
  'git_fetch',
  'git_pull',
  'git_push',
  'git_merge',
  'git_merge_abort',
  'git_rebase',
  'git_rebase_continue',
  'git_rebase_abort',
  'git_cherry_pick',
  'git_cherry_pick_abort',
  'git_stash_create',
  'git_stash_apply',
  'git_stash_pop',
  'git_stash_drop',
  'git_conflict_resolve',
  'git_conflict_mark_resolved',
  'git_merge_continue',
  'git_restore_file',
  'git_revert_commit',
  'git_reset',
  'git_clean',

  // Project intelligence and execution (22)
  'project_map',
  'project_dependency_graph',
  'project_symbol_search',
  'project_find_callers',
  'project_find_implementations',
  'project_entry_points',
  'project_config_summary',
  'project_change_impact',
  'project_detect_tooling',
  'project_list_scripts',
  'project_analyze_failure',
  'workspace_review_changes',
  'workspace_prepare_commit',
  'project_build',
  'project_test',
  'project_test_file',
  'project_lint',
  'project_format_check',
  'project_format',
  'project_coverage',
  'project_build_report',
  'workspace_verify_changes',

  // Security and dependency management (11)
  'dependency_list',
  'dependency_license_report',
  'security_scan',
  'security_secret_scan',
  'workspace_debug_failure',
  'dependency_tree',
  'dependency_outdated',
  'dependency_audit',
  'dependency_add',
  'dependency_remove',
  'dependency_update',

  // Workspace and runtime tools (13)
  'apply_patch',
  'move_path',
  'delete_directory',
  'search_file',
  'glob_files',
  'get_workspace_info',
  'get_environment',
  'git_status',
  'git_branch',
  'git_diff',
  'git_staged_diff',
  'git_log',
  'git_show',
] as const;

describe('MCP action coverage', () => {
  let temporaryRoot: string;
  let processManager: ProcessManager;
  let projectContextStore: ProjectContextStore;

  before(async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'axon-tool-coverage-'));
    const workspaceRoot = join(temporaryRoot, 'workspace');
    await mkdir(join(workspaceRoot, 'src'), { recursive: true });
    await writeFile(
      join(workspaceRoot, 'package.json'),
      JSON.stringify({
        name: 'axon-tool-coverage-fixture',
        version: '1.0.0',
        scripts: { test: 'node --test', build: 'node --version' },
      }, null, 2),
      'utf8',
    );
    await writeFile(join(workspaceRoot, 'src', 'index.ts'), 'export const coverageFixture = true;\n', 'utf8');

    execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: workspaceRoot });
    execFileSync('git', ['config', 'user.name', 'Axon Coverage Test'], { cwd: workspaceRoot });
    execFileSync('git', ['config', 'user.email', 'axon-coverage@example.invalid'], { cwd: workspaceRoot });
    execFileSync('git', ['add', '--all'], { cwd: workspaceRoot });
    execFileSync('git', ['commit', '--quiet', '-m', 'coverage fixture'], { cwd: workspaceRoot });

    const workspace = await createWorkspace(workspaceRoot);
    const approval = new ApprovalService({
      readOnly: false,
      provider: { confirm: async () => false },
    });
    const mutationContext: MutationContext = {
      workspace,
      approval,
      journal: new UndoJournal(workspace.root, join(temporaryRoot, 'journal')),
    };
    const gitContext: GitEngineContext = { workspace, approval };
    const commandContext: CommandContext = {
      workspace,
      approval,
      enabled: false,
      allowlist: ['node', 'npm'],
      denylist: ['cmd', 'powershell', 'bash', 'sh'],
      maximumTimeoutMs: 5_000,
    };
    processManager = new ProcessManager({
      ...commandContext,
      serverPort: 3000,
    });
    projectContextStore = new ProjectContextStore(
      join(temporaryRoot, 'state'),
      workspace.root,
      approval,
    );

    const fakeServer = {
      registerTool: (name: string, config: Record<string, unknown>, handler: ToolHandler) => {
        assert.equal(registeredTools.has(name), false, `Duplicate tool registration: ${name}`);
        registeredTools.set(name, { config, handler });
      },
    } as unknown as McpServer;

    registerWorkspaceReadTools(fakeServer, workspace);
    registerGitReadTools(fakeServer, workspace);
    registerProjectReadTools(fakeServer, workspace);
    registerSecurityReadTools(fakeServer, workspace);
    registerAdvancedReadTools(fakeServer, workspace);
    registerProjectContextTools(fakeServer, projectContextStore, true);
    registerWorkspaceMutationTools(fakeServer, mutationContext);
    registerGitMutationTools(fakeServer, gitContext);
    registerAdvancedMutationTools(fakeServer, gitContext);
    registerWorkspaceCommandTools(fakeServer, commandContext);
    registerWorkspaceProcessTools(fakeServer, processManager);
    registerProjectRunnerTools(fakeServer, commandContext);
    registerDependencyExecTools(fakeServer, commandContext);
  });

  after(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('registers the complete 132-action backend catalogue', () => {
    assert.equal(registeredTools.size, 132);
    assert.equal(toolNamesToExercise.length, 132);
    assert.equal(new Set(toolNamesToExercise).size, 132, 'Tool action test names must be unique');
    assert.deepEqual(
      [...registeredTools.keys()].sort(),
      [...toolNamesToExercise].sort(),
      'Every registered backend action must have a direct handler test',
    );
  });

  for (const toolName of toolNamesToExercise) {
    it(`${toolName} invokes its registered handler and returns an MCP tool result`, async () => {
      const tool = registeredTools.get(toolName);
      assert.ok(tool, `Expected ${toolName} to be registered`);

      const rawResult = await tool.handler({});
      assert.ok(rawResult && typeof rawResult === 'object', `${toolName} returned no result`);

      const result = rawResult as ToolResponse;
      assert.ok(Array.isArray(result.content), `${toolName} did not return MCP content`);
      assert.ok(result.content.length > 0, `${toolName} returned empty MCP content`);
      assert.equal(result.content[0]?.type, 'text', `${toolName} returned an unexpected content type`);
      assert.equal(typeof result.content[0]?.text, 'string', `${toolName} did not return text content`);
    });
  }
});
