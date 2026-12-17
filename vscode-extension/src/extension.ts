import * as vscode from 'vscode';
import {
  createHttpApp,
  createWorkspace,
  parseConfig,
  startHttpServer,
} from 'localbridge-mcp';
import type { HttpAppResult } from 'localbridge-mcp';
import { ExtensionApprovalProvider } from './approval-provider.js';
import { registerVscodeEditorTools } from './editor-tools.js';
import {
  getSidebarViewId,
  LocalBridgeSidebarProvider,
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

let running: RunningServer | undefined;
let startPromise: Promise<void> | undefined;
let starting = false;
let sidebar: LocalBridgeSidebarProvider | undefined;

function readSidebarSettings(): SidebarSettings {
  const settings = vscode.workspace.getConfiguration('localbridge');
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
    throw new Error('Open a workspace folder before starting LocalBridge.');
  }
  const lastWorkspace = context.workspaceState.get<string>('localbridge.lastWorkspace');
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
    placeHolder: 'Choose the workspace folder to expose through LocalBridge',
  });
  return selected?.folder.uri.fsPath;
}

async function startLocalBridge(context: vscode.ExtensionContext): Promise<void> {
  if (running) return;
  if (startPromise) return startPromise;

  starting = true;
  void sidebar?.refresh();
  startPromise = (async () => {
    const root = await selectWorkspaceRoot(context);
    if (!root) return;

    const settings = readSidebarSettings();
    const config = readAppConfig(root);
    const workspace = await createWorkspace(root);
    const approvalProvider = new ExtensionApprovalProvider(APPROVAL_TIMEOUT_MS);
    approvalProvider.subscribe(() => {
      void sidebar?.refresh();
      if (approvalProvider.getPendingApprovals().length > 0) sidebar?.reveal();
    });
    const http = createHttpApp({
      config,
      workspace,
      stateDirectory: context.globalStorageUri.fsPath,
      approvalProvider,
      editorToolRegistrar: registerVscodeEditorTools,
    });

    try {
      const server = await startHttpServer(http.app, config.port);
      running = {
        http,
        server,
        approvalProvider,
        root: workspace.root,
        port: config.port,
        publicUrl: config.publicUrl ?? settings.publicUrl,
        settingsSignature: settingsSignature(settings),
      };
      await context.workspaceState.update('localbridge.lastWorkspace', workspace.root);
    } catch (error) {
      approvalProvider.close();
      await http.close();
      throw error;
    }
  })().finally(() => {
    starting = false;
    startPromise = undefined;
    void sidebar?.refresh();
  });

  return startPromise;
}

async function stopLocalBridge(): Promise<void> {
  const current = running;
  if (!current) return;
  running = undefined;
  current.approvalProvider.close();
  try {
    await current.http.close();
  } finally {
    await new Promise<void>((resolvePromise, reject) => {
      current.server.close((error) => error ? reject(error) : resolvePromise());
    });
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
  const lastWorkspace = context.workspaceState.get<string>('localbridge.lastWorkspace');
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
  const configuration = vscode.workspace.getConfiguration('localbridge');
  const settingKeys = [
    'port', 'publicUrl', 'readOnly', 'enableExec', 'allowMutationsWithReadScope',
    'commandTimeoutMs', 'allowedCommands', 'deniedCommands',
  ];
  const workspaceOverrides = settingKeys.filter((key) => {
    const inspected = configuration.inspect(key);
    return inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined;
  });
  if (workspaceOverrides.length > 0) {
    throw new Error(
      `These settings are overridden by workspace-level values and cannot be changed effectively from User settings: ${workspaceOverrides.join(', ')}. Remove those overrides in VS Code Settings first.`,
    );
  }
  const target = vscode.ConfigurationTarget.Global;
  await Promise.all([
    configuration.update('port', next.port, target),
    configuration.update('publicUrl', publicUrl, target),
    configuration.update('readOnly', next.readOnly, target),
    configuration.update('enableExec', next.enableExec, target),
    configuration.update('allowMutationsWithReadScope', next.allowMutationsWithReadScope, target),
    configuration.update('commandTimeoutMs', next.commandTimeoutMs, target),
    configuration.update('allowedCommands', allowedCommands, target),
    configuration.update('deniedCommands', deniedCommands, target),
  ]);
}

export function activate(context: vscode.ExtensionContext): void {
  sidebar = new LocalBridgeSidebarProvider(context.extensionUri, {
    getState: () => getSidebarState(context),
    start: () => startLocalBridge(context),
    stop: () => stopLocalBridge(),
    saveSettings: saveSidebarSettings,
    resolveApproval: (id, approved) => running?.approvalProvider.resolve(id, approved) ?? false,
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(getSidebarViewId(), sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('localbridge')) void sidebar?.refresh();
    }),
    vscode.commands.registerCommand('localbridge.start', async () => {
      sidebar?.reveal();
      try {
        await startLocalBridge(context);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown startup error.';
        void vscode.window.showErrorMessage(`LocalBridge could not start: ${message}`);
      }
    }),
    vscode.commands.registerCommand('localbridge.stop', async () => {
      try {
        await stopLocalBridge();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown shutdown error.';
        void vscode.window.showErrorMessage(`LocalBridge shutdown warning: ${message}`);
      }
    }),
    vscode.commands.registerCommand('localbridge.status', () => {
      sidebar?.reveal();
      const message = running
        ? `LocalBridge is running for ${running.root} on port ${running.port}.`
        : starting ? 'LocalBridge is starting.' : 'LocalBridge is stopped.';
      void vscode.window.showInformationMessage(message);
    }),
  );
  void sidebar.refresh();
}

export async function deactivate(): Promise<void> {
  await startPromise?.catch(() => undefined);
  await stopLocalBridge().catch(() => undefined);
  sidebar = undefined;
}