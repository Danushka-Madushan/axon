export { parseConfig, getHelpText } from './config/parse.js';
export type { AppConfig } from './config/schema.js';
export { WorkspaceError } from './core/errors.js';
export { isSensitiveRelativePath, isProtectedWritePath, shouldIgnoreDirectory } from './core/policy.js';
export {
  createWorkspace,
  getWorkspaceRelativePath,
  resolveWorkspacePath,
} from './core/workspace.js';
export type { ResolvePathOptions, Workspace, WorkspaceOperation } from './core/workspace.js';
export { createWorkspaceMcpServer } from './server/create-server.js';
export type { CreateServerOptions, EditorToolRegistrar } from './server/create-server.js';
export { createHttpApp, startHttpServer } from './server/http.js';
export type { CreateHttpAppOptions, HttpAppResult } from './server/http.js';
export { createOAuthRouter } from './auth/oauth-server.js';
export type { OAuthServerOptions } from './auth/oauth-server.js';
export { resolveClientMetadata } from './auth/client-metadata.js';
export type { ClientMetadata } from './auth/client-metadata.js';
export { OAuthTokenStore } from './auth/token-store.js';
export { ApprovalDeniedError, ApprovalService, TerminalApprovalProvider, approvalFingerprint } from './core/approval.js';
export type { ApprovalProvider, ApprovalRequest, ApprovalGrant } from './core/approval.js';
export { UndoJournal } from './core/journal.js';
export { AuditLog, auditPathsFromInput, attachToolAudit, formatToolInputForLog } from './core/audit.js';
export type { AuditEvent } from './core/audit.js';
export {
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceDirectory,
  deleteWorkspaceFile,
  editWorkspaceFile,
  moveWorkspacePath,
  undoWorkspaceEdit,
  writeWorkspaceFile,
} from './tools/mutations.js';
export { runWorkspaceCommand, runWorkspaceTests } from './tools/commands.js';
export { ProcessManager } from './tools/processes.js';
export { ProjectContextStore } from './core/project-context.js';
export { emitRuntimeLog } from './core/runtime-log.js';
export type { RuntimeLogEvent, RuntimeLogLevel, RuntimeLogSource, RuntimeLogger } from './core/runtime-log.js';
export {
  getSafeEnvironment,
  getWorkspaceInfo,
  globWorkspaceFiles,
  listWorkspaceFiles,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from './tools/inspection.js';
export {
  getGitBranches,
  getGitDiff,
  getGitLog,
  getGitShow,
  getGitStagedDiff,
  getGitStatus,
} from './tools/git.js';
export {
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
  listGitRemotes,
  listGitStashes,
  previewGitClean,
  readGitConflict,
  searchGitLog,
} from './tools/git-inspect.js';
export {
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
} from './tools/git-mutate.js';
export {
  detectProjectTooling,
  estimateProjectChangeImpact,
  findProjectCallers,
  findProjectImplementations,
  getProjectConfigSummary,
  getProjectDependencyGraph,
  getProjectEntryPoints,
  getProjectMap,
  listProjectScripts,
  searchProjectSymbols,
} from './tools/project-intel.js';
export {
  analyzeProjectFailure,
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
} from './tools/project-runner.js';
export {
  prepareWorkspaceCommit,
  reviewWorkspaceChanges,
} from './tools/workspace-workflows.js';
export {
  addDependencies,
  getDependencyLicenseReport,
  getDependencyOutdated,
  getDependencyTree,
  listDependencies,
  removeDependencies,
  runDependencyAudit,
  updateDependencies,
} from './tools/dependencies.js';
export {
  debugWorkspaceFailure,
  runSecurityScan,
  runSecuritySecretScan,
} from './tools/security.js';
export {
  checkGitRepo,
  createGitTag,
  createGitWorktree,
  deleteGitTag,
  finishGitBisect,
  getGitRepoSummary,
  getGitSubmoduleStatus,
  listGitTags,
  listGitWorktrees,
  pushGitTag,
  removeGitWorktree,
  startGitBisect,
  stepGitBisect,
  updateGitSubmodules,
} from './tools/git-advanced.js';
export {
  checkWorkspaceRelease,
  compareWorkspaceCheckpoint,
  createWorkspaceCheckpoint,
  createWorkspaceFeatureBranch,
  listWorkspaceCheckpoints,
  prepareWorkspacePr,
  restoreWorkspaceCheckpoint,
  syncWorkspaceBranch,
} from './tools/workspace-lifecycle.js';