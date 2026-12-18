import * as vscode from 'vscode';
import { basename } from 'node:path';
import {
  createHttpApp,
  createWorkspace,
  emitRuntimeLog,
  parseConfig,
  startHttpServer,
} from 'mcp-io';
import type { HttpAppResult, RuntimeLogger } from 'mcp-io';
import { ExtensionApprovalProvider } from './approval-provider.js';
import { registerVscodeEditorTools } from './editor-tools.js';
import { migrateLegacyExtensionSettings, migrateLegacyExtensionStorage } from './migrations.js';
import {
  getSidebarViewId,
  McpIoSidebarProvider,
  type SidebarSettings,
  type SidebarState,
} from './sidebar-provider.js';

const APPROVAL_TIMEOUT_MS = 60_000;
const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'python', 'python3', 'git', 'pytest'];
const DEFAULT_DENIED_COMMANDS = [
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe',
];

interface RunningServer {
  readonly http: HttpAppResult;
  readonly server: Awaited<ReturnType<typeof startHttpServer>>;
  readonly approvalProvider: ExtensionApprovalProvider;
  readonly root: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly settingsSignature: string;
}

async function restartMcpIo(context: vscode.ExtensionContext): Promise<void> {
  logExtension('info', 'Restart requested from the MCP-IO sidebar.');
  await stopMcpIo();
  await startMcpIo(context);
}

let running: RunningServer | undefined;
let startPromise: Promise<void> | undefined;
let starting = false;
let sidebar: McpIoSidebarProvider | undefined;
let outputChannel: vscode.LogOutputChannel | undefined;

const runtimeLogger: RuntimeLogger = (event) => {
  const channel = outputChannel;
  if (!channel) return;
  const line = `[${event.source.toUpperCase()}] ${event.message}`;
  if (event.level === 'error') channel.error(line);
  else if (event.level === 'warn') channel.warn(line);
  else channel.info(line);
};

function logExtension(level: 'info' | 'warn' | 'error', message: string): void {
  emitRuntimeLog(runtimeLogger, { level, source: 'extension', message });
}

function revealMcpIoOutput(): void {
  outputChannel?.show(true);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}

function readSidebarSettings(): SidebarSettings {
  const settings = vscode.workspace.getConfiguration('mcp-io');
  const allowedCommands = settings.get<string[]>(
    'allowedCommands',
    (process.env['ALLOWED_COMMANDS'] ?? DEFAULT_ALLOWED_COMMANDS.join(',')).split(',').map((value) => value.trim()).filter(Boolean),
  );
  const deniedCommands = settings.get<string[]>(
    'deniedCommands',
    (process.env['DENIED_COMMANDS'] ?? DEFAULT_DENIED_COMMANDS.join(',')).split(',').map((value) => value.trim()).filter(Boolean),
  );
  return {
    port: settings.get<number>('port', Number(process.env['PORT'] ?? 3000)),
    publicUrl: settings.get<string>('publicUrl', process.env['PUBLIC_URL'] ?? '').trim(),
    readOnly: settings.get<boolean>('readOnly', process.env['READ_ONLY'] === 'true'),
    enableExec: settings.get<boolean>('enableExec', process.env['ENABLE_EXEC'] === 'true'),
    allowMutationsWithReadScope: settings.get<boolean>(
      'allowMutationsWithReadScope',
      process.env['ALLOW_MUTATIONS_WITH_READ_SCOPE'] === 'true',
    ),
    commandTimeoutMs: settings.get<number>('commandTimeoutMs', Number(process.env['COMMAND_TIMEOUT_MS'] ?? 30000)),
    allowedCommands: allowedCommands.join(', '),
    deniedCommands: deniedCommands.join(', '),
  };
}

function settingsSignature(settings: SidebarSettings): string {
  return JSON.stringify(settings);
}

function readAppConfig(root: string) {
  const settings = readSidebarSettings();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKSPACE_ROOT: root,
    PORT: String(settings.port),
    PUBLIC_URL: settings.publicUrl,
    READ_ONLY: String(settings.readOnly),
    ENABLE_EXEC: String(settings.enableExec),
    ALLOW_MUTATIONS_WITH_READ_SCOPE: String(settings.allowMutationsWithReadScope),
    ALLOWED_COMMANDS: settings.allowedCommands.split(',').map((value) => value.trim()).filter(Boolean).join(','),
    DENIED_COMMANDS: settings.deniedCommands.split(',').map((value) => value.trim()).filter(Boolean).join(','),
    COMMAND_TIMEOUT_MS: String(settings.commandTimeoutMs),
  };
  return parseConfig({ argv: [], env, cwd: root }).config;
}

async function selectWorkspaceRoot(context: vscode.ExtensionContext): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    throw new Error('Open a workspace folder before starting MCP-IO.');
  }
  const lastWorkspace = context.workspaceState.get<string>('mcp-io.lastWorkspace');
  if (folders.length === 1) return folders[0]?.uri.fsPath;

  const items: Array<vscode.QuickPickItem & { folder: vscode.WorkspaceFolder }> = folders
    .map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      ...(folder.uri.fsPath === lastWorkspace ? { detail: 'Previously selected workspace' } : {}),
      folder,
    }))
    .sort((left, right) => Number(right.folder.uri.fsPath === lastWorkspace) - Number(left.folder.uri.fsPath === lastWorkspace));
  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: 'Choose the workspace folder to expose through MCP-IO',
  });
  return selected?.folder.uri.fsPath;
}

async function startMcpIo(context: vscode.ExtensionContext): Promise<void> {
  if (running) {
    logExtension('info', 'Start requested while MCP-IO is already running.');
    return;
  }
  if (startPromise) return startPromise;

  starting = true;
  void sidebar?.refresh();
  startPromise = (async () => {
    let approvalProvider: ExtensionApprovalProvider | undefined;
    let http: HttpAppResult | undefined;
    let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    try {
      logExtension('info', 'Starting MCP-IO server…');
      const root = await selectWorkspaceRoot(context);
      if (!root) {
        logExtension('info', 'Server startup cancelled: no workspace was selected.');
        return;
      }

      const settings = readSidebarSettings();
      const config = readAppConfig(root);
      logExtension('info', `Workspace selected: ${basename(root)}`);
      logExtension('info', `Port: ${config.port}`);
      if (config.publicUrl) logExtension('info', `Public HTTPS origin: ${config.publicUrl}`);

      const workspace = await createWorkspace(root);
      approvalProvider = new ExtensionApprovalProvider(APPROVAL_TIMEOUT_MS, 64, runtimeLogger);
      approvalProvider.subscribe(() => {
        void sidebar?.refresh();
        if (approvalProvider?.getPendingApprovals().length) sidebar?.reveal();
      });
      http = createHttpApp({
        config,
        workspace,
        stateDirectory: context.globalStorageUri.fsPath,
        approvalProvider,
        editorToolRegistrar: registerVscodeEditorTools,
        runtimeLogger,
      });

      logExtension('info', `Starting local HTTP listener on 127.0.0.1:${config.port}…`);
      server = await startHttpServer(http.app, config.port);
      await context.workspaceState.update('mcp-io.lastWorkspace', workspace.root);
      running = {
        http,
        server,
        approvalProvider,
        root: workspace.root,
        port: config.port,
        publicUrl: config.publicUrl ?? settings.publicUrl,
        settingsSignature: settingsSignature(settings),
      };

      logExtension('info', 'Checking the local server listener…');
      try {
        const healthResponse = await fetch(`http://127.0.0.1:${config.port}/`, {
          signal: AbortSignal.timeout(3_000),
        });
        logExtension('info', `Server self-check passed (HTTP ${healthResponse.status}; listener is responding).`);
      } catch (healthError) {
        running = undefined;
        throw new Error(`The server started but its self-check could not reach http://127.0.0.1:${config.port}/. ${errorText(healthError)}`);
      }

      logExtension('info', 'MCP server started.');
      logExtension('info', `Workspace roots: ${basename(workspace.root)}`);
      logExtension('info', `Local MCP connector: http://127.0.0.1:${config.port}/mcp`);
      if (config.publicUrl) {
        logExtension('info', `Public MCP endpoint: ${config.publicUrl.replace(/\/$/, '')}/mcp`);
        logExtension('info', `Tunnel target: http://127.0.0.1:${config.port} (configure the HTTPS tunnel separately).`);
      }
      revealMcpIoOutput();
    } catch (error) {
      logExtension('error', `Server startup failed: ${errorText(error)}`);
      approvalProvider?.close();
      if (http) await http.close().catch((closeError: unknown) => {
        logExtension('error', `Cleanup after startup failure failed: ${errorText(closeError)}`);
      });
      if (server) await new Promise<void>((resolvePromise, reject) => {
        server?.close((closeError) => closeError ? reject(closeError) : resolvePromise());
      }).catch((closeError: unknown) => {
        logExtension('error', `Could not close the failed server listener: ${errorText(closeError)}`);
      });
      throw error;
    }
  })().finally(() => {
    starting = false;
    startPromise = undefined;
    void sidebar?.refresh();
  });

  return startPromise;
}

async function stopMcpIo(): Promise<void> {
  const current = running;
  if (!current) {
    logExtension('info', 'Stop requested while MCP-IO is not running.');
    return;
  }
  logExtension('info', 'Stopping MCP-IO server…');
  running = undefined;
  current.approvalProvider.close();
  try {
    try {
      await current.http.close();
    } finally {
      await new Promise<void>((resolvePromise, reject) => {
        current.server.close((error) => error ? reject(error) : resolvePromise());
      });
    }
    logExtension('info', 'MCP server stopped.');
  } catch (error) {
    logExtension('error', `Server shutdown failed: ${errorText(error)}`);
    throw error;
  } finally {
    void sidebar?.refresh();
  }
}

function getSidebarState(context: vscode.ExtensionContext): SidebarState {
  const settings = readSidebarSettings();
  const current = running;
  const activePublicUrl = current?.publicUrl ?? settings.publicUrl;
  const publicEndpoint = activePublicUrl
    ? `${activePublicUrl.replace(/\/$/, '')}/mcp`
    : null;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const lastWorkspace = context.workspaceState.get<string>('mcp-io.lastWorkspace');
  const previouslySelectedOpenFolder = folders.find((folder) => folder.uri.fsPath === lastWorkspace)?.uri.fsPath;
  const workspace = current?.root
    ?? previouslySelectedOpenFolder
    ?? (folders.length === 1 ? folders[0]?.uri.fsPath ?? null : null);
  return {
    server: {
      status: current ? 'running' : starting ? 'starting' : 'stopped',
      workspace,
      port: current?.port ?? settings.port,
      localEndpoint: current ? `http://127.0.0.1:${current.port}/mcp` : null,
      publicEndpoint,
      restartRequired: current !== undefined && current.settingsSignature !== settingsSignature(settings),
    },
    settings,
    approvals: current?.approvalProvider.getPendingApprovals() ?? [],
  };
}

function parseCommandList(value: string, settingName: string): string[] {
  const entries = value.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.some((entry) => entry.length > 100 || /[\r\n\0]/.test(entry))) {
    throw new Error(`${settingName} contains an invalid command name.`);
  }
  return [...new Set(entries)];
}

async function saveSidebarSettings(next: SidebarSettings): Promise<void> {
  if (!Number.isInteger(next.port) || next.port < 1 || next.port > 65_535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }
  if (!Number.isInteger(next.commandTimeoutMs) || next.commandTimeoutMs < 1_000 || next.commandTimeoutMs > 120_000) {
    throw new Error('Command timeout must be between 1000 and 120000 milliseconds.');
  }
  const publicUrl = next.publicUrl.trim();
  if (publicUrl) {
    let parsed: URL;
    try {
      parsed = new URL(publicUrl);
    } catch {
      throw new Error('Public URL must be a valid HTTPS origin.');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
      throw new Error('Public URL must be a clean HTTPS origin without credentials, a path, query or fragment.');
    }
  }

  const allowedCommands = parseCommandList(next.allowedCommands, 'Allowed commands');
  const deniedCommands = parseCommandList(next.deniedCommands, 'Denied commands');
  const configuration = vscode.workspace.getConfiguration('mcp-io');
  const previous = readSidebarSettings();
  const settingKeys = [
    'port', 'publicUrl', 'readOnly', 'enableExec', 'allowMutationsWithReadScope',
    'commandTimeoutMs', 'allowedCommands', 'deniedCommands',
  ] as const;
  const changedKeys = settingKeys.filter((key) => next[key] !== previous[key]);
  if (changedKeys.length === 0) return;

  const workspaceOverrides = changedKeys.filter((key) => {
    const inspected = configuration.inspect(key);
    return inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined;
  });
  if (workspaceOverrides.length > 0) {
    throw new Error(
      `These settings are overridden by workspace-level values and cannot be changed effectively from User settings: ${workspaceOverrides.join(', ')}. Remove those overrides in VS Code Settings first.`,
    );
  }
  const target = vscode.ConfigurationTarget.Global;
  const updates: Thenable<void>[] = [];
  if (changedKeys.includes('port')) updates.push(configuration.update('port', next.port, target));
  if (changedKeys.includes('publicUrl')) updates.push(configuration.update('publicUrl', publicUrl, target));
  if (changedKeys.includes('readOnly')) updates.push(configuration.update('readOnly', next.readOnly, target));
  if (changedKeys.includes('enableExec')) updates.push(configuration.update('enableExec', next.enableExec, target));
  if (changedKeys.includes('allowMutationsWithReadScope')) {
    updates.push(configuration.update('allowMutationsWithReadScope', next.allowMutationsWithReadScope, target));
  }
  if (changedKeys.includes('commandTimeoutMs')) {
    updates.push(configuration.update('commandTimeoutMs', next.commandTimeoutMs, target));
  }
  if (changedKeys.includes('allowedCommands')) updates.push(configuration.update('allowedCommands', allowedCommands, target));
  if (changedKeys.includes('deniedCommands')) updates.push(configuration.update('deniedCommands', deniedCommands, target));
  await Promise.all(updates);
  logExtension('info', `Settings updated: ${changedKeys.join(', ')}.`);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel('MCP-IO', { log: true });
  context.subscriptions.push(outputChannel);
  logExtension('info', 'MCP-IO VS Code extension activated.');

  await migrateLegacyExtensionStorage(context);
  const migratedSettings = await migrateLegacyExtensionSettings(context);
  if (migratedSettings > 0) {
    void vscode.window.showInformationMessage(`MCP-IO migrated ${migratedSettings} setting(s) from the previous extension configuration.`);
  }

  sidebar = new McpIoSidebarProvider(context.extensionUri, {
    getState: () => getSidebarState(context),
    start: () => startMcpIo(context),
    stop: () => stopMcpIo(),
    restart: () => restartMcpIo(context),
    saveSettings: saveSidebarSettings,
    resolveApproval: (id, approved) => running?.approvalProvider.resolve(id, approved) ?? false,
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(getSidebarViewId(), sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('mcp-io')) void sidebar?.refresh();
    }),
    vscode.commands.registerCommand('mcp-io.start', async () => {
      sidebar?.reveal();
      try {
        await startMcpIo(context);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown startup error.';
        void vscode.window.showErrorMessage(`MCP-IO could not start: ${message}`);
      }
    }),
    vscode.commands.registerCommand('mcp-io.stop', async () => {
      try {
        await stopMcpIo();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown shutdown error.';
        void vscode.window.showErrorMessage(`MCP-IO shutdown warning: ${message}`);
      }
    }),
    vscode.commands.registerCommand('mcp-io.status', () => {
      sidebar?.reveal();
      const message = running
        ? `MCP-IO is running for ${running.root} on port ${running.port}.`
        : starting ? 'MCP-IO is starting.' : 'MCP-IO is stopped.';
      void vscode.window.showInformationMessage(message);
    }),
    vscode.commands.registerCommand('mcp-io.showOutput', () => {
      outputChannel?.show(true);
    }),
  );
  void sidebar.refresh();
}

export async function deactivate(): Promise<void> {
  logExtension('info', 'Deactivating MCP-IO extension.');
  await startPromise?.catch(() => undefined);
  await stopMcpIo().catch(() => undefined);
  sidebar = undefined;
}