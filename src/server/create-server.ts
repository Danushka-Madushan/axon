import { McpServer } from '@modelcontextprotocol/server';
import type { AuditLog } from '../core/audit.js';
import { attachToolAudit } from '../core/audit.js';
import type { ApprovalProvider } from '../core/approval.js';
import { ApprovalService } from '../core/approval.js';
import { UndoJournal } from '../core/journal.js';
import type { Workspace } from '../core/workspace.js';
import { registerWorkspaceMutationTools, registerWorkspaceReadTools } from '../tools/register.js';
import { registerGitMutationTools, registerGitReadTools } from '../tools/register-git.js';
import { registerProjectReadTools, registerProjectRunnerTools } from '../tools/register-project.js';
import { registerDependencyExecTools, registerSecurityReadTools } from '../tools/register-security.js';
import { registerAdvancedMutationTools, registerAdvancedReadTools } from '../tools/register-advanced.js';
import { registerProjectContextTools, registerWorkspaceCommandTools, registerWorkspaceProcessTools } from '../tools/register.js';
import type { ProcessManager } from '../tools/processes.js';
import type { ProjectContextStore } from '../core/project-context.js';
import type { RuntimeLogger } from '../core/runtime-log.js';

export type EditorToolRegistrar = (server: McpServer, workspace: Workspace) => void;

export interface CreateServerOptions {
  readonly readOnly?: boolean;
  readonly allowMutations?: boolean;
  readonly allowExec?: boolean;
  readonly commandAllowlist?: readonly string[];
  readonly commandDenylist?: readonly string[];
  readonly commandTimeoutMs?: number;
  readonly processManager?: ProcessManager;
  readonly projectContextStore?: ProjectContextStore;
  readonly editorToolRegistrar?: EditorToolRegistrar;
  readonly approvalProvider?: ApprovalProvider;
  readonly stateDirectory?: string;
  readonly auditLog?: AuditLog;
  readonly runtimeLogger?: RuntimeLogger;
}

export function createWorkspaceMcpServer(workspace: Workspace, options: CreateServerOptions = {}): McpServer {
  // Every request receives a fresh server with a fixed, scope-filtered tool
  // catalogue. We do not support live tool-list mutations or notifications.
  const server = new McpServer(
    { name: 'axon', version: '0.1.0' },
    { capabilities: { tools: { listChanged: false } } },
  );
  if (options.auditLog) attachToolAudit(server, options.auditLog, options.runtimeLogger);
  registerWorkspaceReadTools(server, workspace);
  registerGitReadTools(server, workspace);
  registerProjectReadTools(server, workspace);
  registerSecurityReadTools(server, workspace);
  registerAdvancedReadTools(server, workspace);
  if (options.projectContextStore) {
    registerProjectContextTools(server, options.projectContextStore, !options.readOnly && options.allowMutations === true);
  }
  if (!options.readOnly && options.allowMutations === true) {
    const mutationApproval = new ApprovalService({
      readOnly: false,
      ...(options.approvalProvider ? { provider: options.approvalProvider } : {}),
    });
    registerWorkspaceMutationTools(server, {
      workspace,
      approval: mutationApproval,
      journal: new UndoJournal(workspace.root, options.stateDirectory),
    });
    registerGitMutationTools(server, {
      workspace,
      approval: mutationApproval,
    });
    registerAdvancedMutationTools(server, {
      workspace,
      approval: mutationApproval,
    });
  }
  if (options.allowExec) {
    const commandContext = {
      workspace,
      approval: new ApprovalService({
        readOnly: false,
        ...(options.approvalProvider ? { provider: options.approvalProvider } : {}),
      }),
      enabled: true,
      allowlist: options.commandAllowlist ?? [],
      denylist: options.commandDenylist ?? [],
      maximumTimeoutMs: options.commandTimeoutMs ?? 30_000,
    };
    registerWorkspaceCommandTools(server, commandContext);
    registerProjectRunnerTools(server, commandContext);
    registerDependencyExecTools(server, commandContext);
    if (options.processManager) registerWorkspaceProcessTools(server, options.processManager);
  }
  options.editorToolRegistrar?.(server, workspace);
  return server;
}