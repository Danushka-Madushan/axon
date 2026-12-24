import type { McpServer } from '@modelcontextprotocol/server';
import { WorkspaceError } from '../core/errors.js';
import type { Workspace } from '../core/workspace.js';
import type { GitEngineContext } from './git-common.js';
import {
  checkGitRepo,
  createGitTag,
  createGitWorktree,
  deleteGitTag,
  finishGitBisect,
  getGitRepoSummary,
  getGitSubmoduleStatus,
  gitAdvancedActionOutputSchema,
  gitBisectStartInputSchema,
  gitBisectStepInputSchema,
  gitRepoCheckOutputSchema,
  gitRepoSummaryOutputSchema,
  gitSubmoduleStatusOutputSchema,
  gitSubmoduleUpdateInputSchema,
  gitTagCreateInputSchema,
  gitTagDeleteInputSchema,
  gitTagListInputSchema,
  gitTagListOutputSchema,
  gitTagPushInputSchema,
  gitWorktreeCreateInputSchema,
  gitWorktreeListOutputSchema,
  gitWorktreeRemoveInputSchema,
  listGitTags,
  listGitWorktrees,
  pushGitTag,
  removeGitWorktree,
  startGitBisect,
  stepGitBisect,
  updateGitSubmodules,
} from './git-advanced.js';
import { gitActionOutputSchema } from './git-mutate.js';
import {
  checkWorkspaceRelease,
  compareWorkspaceCheckpoint,
  createWorkspaceCheckpoint,
  createWorkspaceFeatureBranch,
  listWorkspaceCheckpoints,
  prepareWorkspacePr,
  restoreWorkspaceCheckpoint,
  syncWorkspaceBranch,
  workspaceCheckpointCompareOutputSchema,
  workspaceCheckpointCreateInputSchema,
  workspaceCheckpointListOutputSchema,
  workspaceCheckpointRefInputSchema,
  workspaceCreateFeatureBranchInputSchema,
  workspacePreparePrInputSchema,
  workspacePreparePrOutputSchema,
  workspaceReleaseCheckOutputSchema,
  workspaceSyncBranchInputSchema,
} from './workspace-lifecycle.js';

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
      : 'An unexpected advanced Git/lifecycle error occurred.';
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

function formatAction(res: { summary: string; output: string; truncated: boolean }): string {
  const parts = [res.summary];
  if (res.output) parts.push(res.output);
  if (res.truncated) parts.push('[output truncated]');
  return parts.join('\n');
}

export function registerAdvancedReadTools(server: McpServer, workspace: Workspace): void {
  const ro = (title: string) => ({
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  server.registerTool(
    'git_tag_list',
    {
      title: 'List Git tags',
      description: 'List local Git tags sorted by creator date, optionally filtered by a glob pattern.',
      inputSchema: gitTagListInputSchema,
      outputSchema: gitTagListOutputSchema,
      annotations: ro('List Git tags'),
    },
    async (input) => {
      try {
        const output = await listGitTags(workspace, input);
        const text = output.tags.map((t) => `${t.name} ${t.hash} ${t.date} ${t.subject}`).join('\n') || 'No tags found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_worktree_list',
    {
      title: 'List Git worktrees',
      description: 'List linked Git worktrees and their branch/commit state.',
      inputSchema: undefined,
      outputSchema: gitWorktreeListOutputSchema,
      annotations: ro('List Git worktrees'),
    },
    async () => {
      try {
        const output = await listGitWorktrees(workspace);
        const text = output.worktrees.map((w) => `${w.path} [${w.branch}] ${w.head}`).join('\n') || 'No worktrees found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_submodule_status',
    {
      title: 'Inspect Git submodule status',
      description: 'Inspect configured Git submodules and their pinned revisions.',
      inputSchema: undefined,
      outputSchema: gitSubmoduleStatusOutputSchema,
      annotations: ro('Inspect Git submodule status'),
    },
    async () => {
      try {
        const output = await getGitSubmoduleStatus(workspace);
        const text = output.submodules.map((s) => `[${s.state}] ${s.path} ${s.hash}`).join('\n') || 'No submodules configured.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_repo_check',
    {
      title: 'Check Git repository integrity',
      description: 'Run git fsck connectivity checks and report bounded findings.',
      inputSchema: undefined,
      outputSchema: gitRepoCheckOutputSchema,
      annotations: ro('Check Git repository integrity'),
    },
    async () => {
      try {
        const output = await checkGitRepo(workspace);
        return successResult(output, output.ok ? 'Repository integrity check passed.' : `Repository check reported ${output.findings.length} finding(s).`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_repo_summary',
    {
      title: 'Summarize Git repository state',
      description: 'Summarize current branch, working tree cleanliness, redacted remotes, tags, active operations, and recent commits.',
      inputSchema: undefined,
      outputSchema: gitRepoSummaryOutputSchema,
      annotations: ro('Summarize Git repository state'),
    },
    async () => {
      try {
        const output = await getGitRepoSummary(workspace);
        return successResult(
          output,
          `Branch: ${output.branch} (${output.clean ? 'clean' : `${output.changedCount} change(s)`})\nRemotes: ${output.remoteCount}, Tags: ${output.tagCount}, Active ops: ${output.activeOperations.join(', ') || 'none'}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_prepare_pr',
    {
      title: 'Prepare local PR summary',
      description: 'Prepare a local change summary, commit range, and suggested title/body against a base branch. Does NOT create a hosted pull request.',
      inputSchema: workspacePreparePrInputSchema,
      outputSchema: workspacePreparePrOutputSchema,
      annotations: ro('Prepare local PR summary'),
    },
    async (input) => {
      try {
        const output = await prepareWorkspacePr(workspace, input);
        return successResult(output, `Title: ${output.suggestedTitle}\n\n${output.suggestedBody}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_checkpoint_list',
    {
      title: 'List workspace checkpoints',
      description: 'List recoverable Axon checkpoints saved in the repository stash. Each checkpoint is identified by its stable commit hash.',
      inputSchema: undefined,
      outputSchema: workspaceCheckpointListOutputSchema,
      annotations: ro('List workspace checkpoints'),
    },
    async () => {
      try {
        const output = await listWorkspaceCheckpoints(workspace);
        const text = output.checkpoints.map((c) => `${c.ref} ${c.date} — ${c.label}`).join('\n') || 'No checkpoints found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_checkpoint_compare',
    {
      title: 'Compare workspace against checkpoint',
      description: 'Show a bounded diff comparing the current workspace with a selected checkpoint. Supply the stable commit hash returned by the checkpoint list.',
      inputSchema: workspaceCheckpointRefInputSchema,
      outputSchema: workspaceCheckpointCompareOutputSchema,
      annotations: ro('Compare workspace against checkpoint'),
    },
    async (input) => {
      try {
        const output = await compareWorkspaceCheckpoint(workspace, input);
        return successResult(output, output.diff);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_release_check',
    {
      title: 'Check local release readiness',
      description: 'Check working tree cleanliness, active Git ops, package.json version, CHANGELOG presence, and tag conflicts. Does NOT publish or deploy.',
      inputSchema: undefined,
      outputSchema: workspaceReleaseCheckOutputSchema,
      annotations: ro('Check local release readiness'),
    },
    async () => {
      try {
        const output = await checkWorkspaceRelease(workspace);
        const lines = output.checks.map((c) => `[${c.passed ? 'PASS' : 'WARN'}] ${c.name}: ${c.detail}`).join('\n');
        return successResult(output, `Release ready: ${output.ready ? 'YES' : 'NO'}\n${lines}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

export function registerAdvancedMutationTools(server: McpServer, ctx: GitEngineContext): void {
  const mut = (title: string, destructive = true, openWorld = false) => ({
    title,
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: false,
    openWorldHint: openWorld,
  });

  server.registerTool(
    'git_tag_create',
    {
      title: 'Create Git tag',
      description: 'Create a lightweight or annotated tag at a validated revision. Requires local owner approval.',
      inputSchema: gitTagCreateInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Create Git tag', false),
    },
    async (input) => {
      try {
        const output = await createGitTag(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_tag_delete',
    {
      title: 'Delete local Git tag',
      description: 'Delete a local Git tag. Requires local owner approval.',
      inputSchema: gitTagDeleteInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Delete local Git tag'),
    },
    async (input) => {
      try {
        const output = await deleteGitTag(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_tag_push',
    {
      title: 'Push Git tag',
      description: 'Push an explicit local tag to a configured remote. Requires local owner approval.',
      inputSchema: gitTagPushInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Push Git tag', true, true),
    },
    async (input) => {
      try {
        const output = await pushGitTag(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_worktree_create',
    {
      title: 'Create Git worktree',
      description: 'Create a linked Git worktree at a workspace-relative path for a revision or new branch. Requires local owner approval.',
      inputSchema: gitWorktreeCreateInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Create Git worktree', false),
    },
    async (input) => {
      try {
        const output = await createGitWorktree(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_worktree_remove',
    {
      title: 'Remove Git worktree',
      description: 'Remove a linked Git worktree (safe by default; force=true discards dirty changes). Requires local owner approval.',
      inputSchema: gitWorktreeRemoveInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Remove Git worktree'),
    },
    async (input) => {
      try {
        const output = await removeGitWorktree(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_submodule_update',
    {
      title: 'Update Git submodules',
      description: 'Update explicitly selected submodules. Requires local owner approval.',
      inputSchema: gitSubmoduleUpdateInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Update Git submodules', true, true),
    },
    async (input) => {
      try {
        const output = await updateGitSubmodules(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_bisect_start',
    {
      title: 'Start Git bisect',
      description: 'Start a bisect session with validated good/bad revisions. Requires local owner approval.',
      inputSchema: gitBisectStartInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Start Git bisect', false),
    },
    async (input) => {
      try {
        const output = await startGitBisect(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_bisect_step',
    {
      title: 'Step Git bisect',
      description: 'Mark the current bisect commit good, bad, or skip and advance. Requires local owner approval.',
      inputSchema: gitBisectStepInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Step Git bisect', false),
    },
    async (input) => {
      try {
        const output = await stepGitBisect(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_bisect_finish',
    {
      title: 'Finish Git bisect',
      description: 'End the active bisect session and restore original HEAD. Requires local owner approval.',
      inputSchema: undefined,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Finish Git bisect', false),
    },
    async () => {
      try {
        const output = await finishGitBisect(ctx);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_create_feature_branch',
    {
      title: 'Create and switch to feature branch',
      description: 'Create a validated branch from HEAD or startPoint and switch to it. Requires local owner approval.',
      inputSchema: workspaceCreateFeatureBranchInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: mut('Create and switch to feature branch', false),
    },
    async (input) => {
      try {
        const output = await createWorkspaceFeatureBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_sync_branch',
    {
      title: 'Sync current branch with remote',
      description: 'Fetch from remote and integrate changes using an explicit strategy (ff-only, merge, rebase). Requires local owner approval.',
      inputSchema: workspaceSyncBranchInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: mut('Sync current branch with remote', true, true),
    },
    async (input) => {
      try {
        const output = await syncWorkspaceBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_checkpoint_create',
    {
      title: 'Create workspace checkpoint',
      description: 'Save repository-root state as a recoverable named Axon checkpoint in the stash. Requires the Axon workspace to be the repository root and local owner approval.',
      inputSchema: workspaceCheckpointCreateInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Create workspace checkpoint', false),
    },
    async (input) => {
      try {
        const output = await createWorkspaceCheckpoint(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'workspace_checkpoint_restore',
    {
      title: 'Restore workspace checkpoint',
      description: 'Apply a selected Axon checkpoint by its stable commit hash onto the repository-root working tree (keeps the checkpoint). Requires the Axon workspace to be the repository root and fresh local owner approval.',
      inputSchema: workspaceCheckpointRefInputSchema,
      outputSchema: gitAdvancedActionOutputSchema,
      annotations: mut('Restore workspace checkpoint'),
    },
    async (input) => {
      try {
        const output = await restoreWorkspaceCheckpoint(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
