import type { McpServer } from '@modelcontextprotocol/server';
import { WorkspaceError } from '../core/errors.js';
import type { Workspace } from '../core/workspace.js';
import type { GitEngineContext } from './git-common.js';
import {
  getGitBlame,
  getGitCommitDetails,
  getGitConflictStatus,
  getGitDiffBranch,
  getGitDiffCommit,
  getGitDiffFile,
  getGitDiffStagedScoped,
  getGitFileHistory,
  getGitRangeDiff,
  getGitRemoteInfo,
  getGitShowFile,
  gitBlameInputSchema,
  gitBlameOutputSchema,
  gitCleanPreviewInputSchema,
  gitCleanPreviewOutputSchema,
  gitCommitDetailsInputSchema,
  gitCommitDetailsOutputSchema,
  gitCommitListOutputSchema,
  gitConflictReadInputSchema,
  gitConflictReadOutputSchema,
  gitConflictStatusOutputSchema,
  gitDiffBranchInputSchema,
  gitDiffCommitInputSchema,
  gitDiffFileInputSchema,
  gitDiffStagedInputSchema,
  gitFileHistoryInputSchema,
  gitLogSearchInputSchema,
  gitRangeDiffInputSchema,
  gitRemoteInfoInputSchema,
  gitRemoteInfoOutputSchema,
  gitRemoteListOutputSchema,
  gitScopedTextOutputSchema,
  gitShowFileInputSchema,
  gitShowFileOutputSchema,
  gitStashListOutputSchema,
  listGitRemotes,
  listGitStashes,
  previewGitClean,
  readGitConflict,
  searchGitLog,
} from './git-inspect.js';
import {
  abortGitMerge,
  abortGitCherryPick,
  abortGitRebase,
  applyGitStash,
  cherryPickGitCommit,
  cleanGitUntracked,
  continueGitMerge,
  continueGitRebase,
  createGitBranch,
  createGitCommit,
  createGitStash,
  deleteGitBranch,
  dropGitStash,
  fetchGitRemote,
  gitActionOutputSchema,
  gitBranchCreateInputSchema,
  gitBranchDeleteInputSchema,
  gitBranchSwitchInputSchema,
  gitCherryPickInputSchema,
  gitCleanInputSchema,
  gitCommitInputSchema,
  gitConflictMarkResolvedInputSchema,
  gitConflictResolveInputSchema,
  gitFetchInputSchema,
  gitMergeContinueInputSchema,
  gitMergeInputSchema,
  gitPullInputSchema,
  gitPushInputSchema,
  gitRebaseInputSchema,
  gitResetInputSchema,
  gitRestoreFileInputSchema,
  gitRevertCommitInputSchema,
  gitStageInputSchema,
  gitStashCreateInputSchema,
  gitStashRefInputSchema,
  gitUnstageInputSchema,
  markGitConflictResolved,
  mergeGitBranch,
  popGitStash,
  pullGitRemote,
  pushGitRemote,
  rebaseGitBranch,
  resetGitBranch,
  resolveGitConflict,
  restoreGitFiles,
  revertGitCommit,
  stageGitPaths,
  switchGitBranch,
  unstageGitPaths,
} from './git-mutate.js';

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
      : 'An unexpected Git error occurred.';
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

function formatAction(output: { summary: string; output: string; truncated: boolean }): string {
  const parts = [output.summary];
  if (output.output) parts.push(output.output);
  if (output.truncated) parts.push('[output truncated]');
  return parts.join('\n');
}

export function registerGitReadTools(server: McpServer, workspace: Workspace): void {


  server.registerTool(
    'git_remote_list',
    {
      title: 'List Git remotes',
      description: 'List configured Git remotes and their fetch/push URLs with credential material redacted.',
      inputSchema: undefined,
      outputSchema: gitRemoteListOutputSchema,
      annotations: {
        title: 'List Git remotes',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await listGitRemotes(workspace);
        const text = output.remotes.map((r) => `${r.name}\tfetch=${r.fetchUrl}\tpush=${r.pushUrl}`).join('\n') || 'No remotes configured.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_remote_info',
    {
      title: 'Inspect Git remote',
      description: 'Inspect a remote configuration, redacted URLs, upstream tracking branch, ahead/behind counts, and remote-tracking branches.',
      inputSchema: gitRemoteInfoInputSchema,
      outputSchema: gitRemoteInfoOutputSchema,
      annotations: {
        title: 'Inspect Git remote',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitRemoteInfo(workspace, input);
        const tracking = output.upstream ? `${output.upstream} (ahead ${output.ahead ?? 0}, behind ${output.behind ?? 0})` : 'none';
        return successResult(output, `${output.name} (${output.fetchUrl})\nBranch: ${output.currentBranch} -> ${tracking}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_stash_list',
    {
      title: 'List Git stashes',
      description: 'List available stash entries and their metadata.',
      inputSchema: undefined,
      outputSchema: gitStashListOutputSchema,
      annotations: {
        title: 'List Git stashes',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await listGitStashes(workspace);
        const text = output.stashes.map((s) => `${s.ref} ${s.hash.slice(0, 12)} ${s.date} ${s.subject}`).join('\n') || 'No stashes found.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_diff_file',
    {
      title: 'Diff a single Git file',
      description: 'Show bounded staged or unstaged changes for one workspace-relative file.',
      inputSchema: gitDiffFileInputSchema,
      outputSchema: gitScopedTextOutputSchema,
      annotations: {
        title: 'Diff a single Git file',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitDiffFile(workspace, input);
        return successResult(output, output.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_diff_branch',
    {
      title: 'Diff Git branches',
      description: 'Compare two revisions/branches or compare a base branch against the current working tree, excluding sensitive and out-of-workspace paths.',
      inputSchema: gitDiffBranchInputSchema,
      outputSchema: gitScopedTextOutputSchema,
      annotations: {
        title: 'Diff Git branches',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitDiffBranch(workspace, input);
        return successResult(output, output.text || 'No visible changes.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_diff_commit',
    {
      title: 'Diff a Git commit',
      description: 'Compare a commit against its parent or another revision, excluding sensitive and out-of-workspace paths.',
      inputSchema: gitDiffCommitInputSchema,
      outputSchema: gitScopedTextOutputSchema,
      annotations: {
        title: 'Diff a Git commit',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitDiffCommit(workspace, input);
        return successResult(output, output.text || 'No visible changes.');
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_diff_staged',
    {
      title: 'Get scoped staged Git diff',
      description: 'Show the staged patch, optionally scoped to explicit workspace-relative paths.',
      inputSchema: gitDiffStagedInputSchema,
      outputSchema: gitScopedTextOutputSchema,
      annotations: {
        title: 'Get scoped staged Git diff',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitDiffStagedScoped(workspace, input);
        return successResult(output, output.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_log_search',
    {
      title: 'Search Git commit history',
      description: 'Search commit history by literal message query, author, date range, or workspace-relative path.',
      inputSchema: gitLogSearchInputSchema,
      outputSchema: gitCommitListOutputSchema,
      annotations: {
        title: 'Search Git commit history',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await searchGitLog(workspace, input);
        const text = output.commits.map((c) => `${c.hash.slice(0, 12)} ${c.date} ${c.author}: ${c.subject}`).join('\n') || 'No matching commits.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_file_history',
    {
      title: 'Get Git file history',
      description: 'List commits that changed a specified workspace-relative file (following renames).',
      inputSchema: gitFileHistoryInputSchema,
      outputSchema: gitCommitListOutputSchema,
      annotations: {
        title: 'Get Git file history',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitFileHistory(workspace, input);
        const text = output.commits.map((c) => `${c.hash.slice(0, 12)} ${c.date} ${c.author}: ${c.subject}`).join('\n') || 'No commits found for this file.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_blame',
    {
      title: 'Blame a Git file',
      description: 'Show line-level authorship and commit metadata for a workspace-relative file or line range.',
      inputSchema: gitBlameInputSchema,
      outputSchema: gitBlameOutputSchema,
      annotations: {
        title: 'Blame a Git file',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitBlame(workspace, input);
        const text = output.lines.map((l) => `${l.lineNumber}: ${l.commit} (${l.author}) ${l.content}`).join('\n') || 'No blame lines.';
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_commit_details',
    {
      title: 'Inspect Git commit details',
      description: 'Return commit metadata, changed workspace-relative paths, and an optional bounded patch.',
      inputSchema: gitCommitDetailsInputSchema,
      outputSchema: gitCommitDetailsOutputSchema,
      annotations: {
        title: 'Inspect Git commit details',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitCommitDetails(workspace, input);
        const files = output.changedFiles.map((f) => `${f.status} ${f.path}`).join('\n');
        const text = `${output.hash} ${output.authorDate} ${output.author}\n${output.subject}\n${files}${output.patch ? `\n\n${output.patch}` : ''}`;
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_range_diff',
    {
      title: 'Compare Git commit ranges',
      description: 'Compare two commit ranges (A..B) to review rebased or amended series.',
      inputSchema: gitRangeDiffInputSchema,
      outputSchema: gitScopedTextOutputSchema,
      annotations: {
        title: 'Compare Git commit ranges',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitRangeDiff(workspace, input);
        return successResult(output, output.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_show_file',
    {
      title: 'Read file at Git revision',
      description: 'Read a workspace-relative file as it existed at a validated Git revision.',
      inputSchema: gitShowFileInputSchema,
      outputSchema: gitShowFileOutputSchema,
      annotations: {
        title: 'Read file at Git revision',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await getGitShowFile(workspace, input);
        return successResult(output, output.content);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_conflict_status',
    {
      title: 'Inspect Git conflict status',
      description: 'Report in-progress operations (merge, rebase, cherry-pick, revert, bisect) and unmerged paths with their index stages.',
      inputSchema: undefined,
      outputSchema: gitConflictStatusOutputSchema,
      annotations: {
        title: 'Inspect Git conflict status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await getGitConflictStatus(workspace);
        const active = [
          output.mergeInProgress ? 'merge' : null,
          output.rebaseInProgress ? 'rebase' : null,
          output.cherryPickInProgress ? 'cherry-pick' : null,
          output.revertInProgress ? 'revert' : null,
          output.bisectInProgress ? 'bisect' : null,
        ].filter(Boolean);
        const paths = output.unmerged.map((u) => `${u.path} (stages: ${u.stages.join(',')})`).join('\n');
        return successResult(output, `Active: ${active.join(', ') || 'none'}\nUnmerged:\n${paths || '(none)'}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_conflict_read',
    {
      title: 'Read Git conflict versions',
      description: 'Read the base, ours, and theirs index versions for a conflicted workspace-relative file.',
      inputSchema: gitConflictReadInputSchema,
      outputSchema: gitConflictReadOutputSchema,
      annotations: {
        title: 'Read Git conflict versions',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await readGitConflict(workspace, input);
        return successResult(output, `Conflict versions loaded for ${output.path}.`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_clean_preview',
    {
      title: 'Preview untracked files to clean',
      description: 'List untracked files (and optionally directories) that git_clean would remove, returning a previewHash required for approval-bound deletion.',
      inputSchema: gitCleanPreviewInputSchema,
      outputSchema: gitCleanPreviewOutputSchema,
      annotations: {
        title: 'Preview untracked files to clean',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await previewGitClean(workspace, input);
        const text = `${output.paths.length} path(s) would be removed (previewHash: ${output.previewHash}).\n${output.paths.join('\n')}`;
        return successResult(output, text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

export function registerGitMutationTools(server: McpServer, ctx: GitEngineContext): void {


  server.registerTool(
    'git_stage',
    {
      title: 'Stage Git paths',
      description: 'Stage explicit workspace-relative paths or all non-sensitive workspace changes. Requires local owner approval.',
      inputSchema: gitStageInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Stage Git paths',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await stageGitPaths(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_unstage',
    {
      title: 'Unstage Git paths',
      description: 'Unstage selected workspace-relative paths without discarding working-tree changes. Requires local owner approval.',
      inputSchema: gitUnstageInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Unstage Git paths',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await unstageGitPaths(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_commit',
    {
      title: 'Create Git commit',
      description: 'Create a commit on the current branch with the supplied message. Requires local owner approval.',
      inputSchema: gitCommitInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Create Git commit',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await createGitCommit(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_branch_create',
    {
      title: 'Create Git branch',
      description: 'Create a local branch from HEAD or an explicit startPoint, optionally switching to it. Requires local owner approval.',
      inputSchema: gitBranchCreateInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Create Git branch',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await createGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_branch_switch',
    {
      title: 'Switch Git branch',
      description: 'Switch to an existing local branch. Blocked while another Git operation is in progress. Requires local owner approval.',
      inputSchema: gitBranchSwitchInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Switch Git branch',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await switchGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_branch_delete',
    {
      title: 'Delete Git branch',
      description: 'Delete a local branch (safe -d by default; explicit force=true uses -D). Requires local owner approval.',
      inputSchema: gitBranchDeleteInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Delete Git branch',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await deleteGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_fetch',
    {
      title: 'Fetch from Git remote',
      description: 'Fetch updates from a configured remote without modifying the working tree. Requires local owner approval.',
      inputSchema: gitFetchInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Fetch from Git remote',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const output = await fetchGitRemote(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_pull',
    {
      title: 'Pull from Git remote',
      description: 'Fetch and integrate remote changes using an explicit strategy (ff-only, merge, or rebase). Requires local owner approval.',
      inputSchema: gitPullInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Pull from Git remote',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const output = await pullGitRemote(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_push',
    {
      title: 'Push to Git remote',
      description: 'Push a local branch without force flags. Every push requires explicit local owner approval; the destination URL and branch are shown before the push is performed.',
      inputSchema: gitPushInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Push to Git remote',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const output = await pushGitRemote(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_merge',
    {
      title: 'Merge Git branch',
      description: 'Merge a selected branch or revision into the current branch. Requires local owner approval.',
      inputSchema: gitMergeInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Merge Git branch',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await mergeGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_merge_abort',
    {
      title: 'Abort Git merge',
      description: 'Abort the in-progress merge and restore the pre-merge branch state. Requires local owner approval.',
      inputSchema: undefined,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Abort Git merge',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await abortGitMerge(ctx);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_rebase',
    {
      title: 'Rebase Git branch',
      description: 'Rebase the current branch onto a selected base revision. Requires local owner approval.',
      inputSchema: gitRebaseInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Rebase Git branch',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await rebaseGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_rebase_continue',
    {
      title: 'Continue Git rebase',
      description: 'Continue a paused rebase after all conflicts are resolved. Requires local owner approval.',
      inputSchema: undefined,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Continue Git rebase',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await continueGitRebase(ctx);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_rebase_abort',
    {
      title: 'Abort Git rebase',
      description: 'Abort an in-progress rebase and restore the original branch state. Requires local owner approval.',
      inputSchema: undefined,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Abort Git rebase',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await abortGitRebase(ctx);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_cherry_pick',
    {
      title: 'Cherry-pick Git commit',
      description: 'Apply a selected commit onto the current branch. Requires local owner approval.',
      inputSchema: gitCherryPickInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Cherry-pick Git commit',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await cherryPickGitCommit(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_cherry_pick_abort',
    {
      title: 'Abort Git cherry-pick',
      description: 'Abort an in-progress cherry-pick. Requires local owner approval.',
      inputSchema: undefined,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Abort Git cherry-pick',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const output = await abortGitCherryPick(ctx);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_stash_create',
    {
      title: 'Create Git stash',
      description: 'Save selected or all working-tree changes to a new stash entry. Requires local owner approval.',
      inputSchema: gitStashCreateInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Create Git stash',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await createGitStash(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_stash_apply',
    {
      title: 'Apply Git stash',
      description: 'Apply a selected stash entry without removing it. Requires local owner approval.',
      inputSchema: gitStashRefInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Apply Git stash',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await applyGitStash(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_stash_pop',
    {
      title: 'Pop Git stash',
      description: 'Apply and remove a selected stash entry. Requires local owner approval.',
      inputSchema: gitStashRefInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Pop Git stash',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await popGitStash(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_stash_drop',
    {
      title: 'Drop Git stash',
      description: 'Delete a selected stash entry permanently. Requires local owner approval.',
      inputSchema: gitStashRefInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Drop Git stash',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await dropGitStash(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_conflict_resolve',
    {
      title: 'Resolve Git conflict',
      description: 'Resolve a conflicted file using ours, theirs, or explicitly supplied content, then stage it. Requires local owner approval.',
      inputSchema: gitConflictResolveInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Resolve Git conflict',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await resolveGitConflict(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_conflict_mark_resolved',
    {
      title: 'Mark Git conflict resolved',
      description: 'Verify conflict markers are removed from a file and stage it. Requires local owner approval.',
      inputSchema: gitConflictMarkResolvedInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Mark Git conflict resolved',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await markGitConflictResolved(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_merge_continue',
    {
      title: 'Complete Git merge',
      description: 'Complete an in-progress merge after all conflicts are resolved. Requires local owner approval.',
      inputSchema: gitMergeContinueInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Complete Git merge',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await continueGitMerge(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_restore_file',
    {
      title: 'Restore Git files',
      description: 'Restore selected paths from index, HEAD, or an explicit revision. Requires local owner approval.',
      inputSchema: gitRestoreFileInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Restore Git files',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await restoreGitFiles(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_revert_commit',
    {
      title: 'Revert Git commit',
      description: 'Create a commit (or staged changes with noCommit=true) that reverses a selected commit. Requires local owner approval.',
      inputSchema: gitRevertCommitInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Revert Git commit',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await revertGitCommit(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_reset',
    {
      title: 'Reset Git branch',
      description: 'Move HEAD using an explicit mode (soft, mixed, or hard) and target revision. Requires local owner approval.',
      inputSchema: gitResetInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Reset Git branch',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await resetGitBranch(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'git_clean',
    {
      title: 'Clean previewed untracked files',
      description: 'Permanently delete only the exact untracked paths returned by git_clean_preview matching previewHash. Requires fresh local owner approval.',
      inputSchema: gitCleanInputSchema,
      outputSchema: gitActionOutputSchema,
      annotations: {
        title: 'Clean previewed untracked files',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const output = await cleanGitUntracked(ctx, input);
        return successResult(output, formatAction(output));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
