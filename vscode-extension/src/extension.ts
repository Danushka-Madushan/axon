import * as vscode from 'vscode';
import {
  createHttpApp,
  createWorkspace,
  parseConfig,
  startHttpServer,
} from 'localbridge-mcp';
import type {
  ApprovalProvider,
  ApprovalRequest,
  HttpAppResult,
} from 'localbridge-mcp';
import { registerVscodeEditorTools } from './editor-tools.js';

const APPROVAL_TIMEOUT_MS = 60_000;

class VSCodeApprovalProvider implements ApprovalProvider {
  private closed = false;
  private readonly pending = new Set<() => void>();

  public confirm(request: ApprovalRequest): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);

    const details = [
      request.paths.length > 0 ? `Paths: ${request.paths.join(', ')}` : 'Paths: (none)',
      request.undoable ? 'Undo snapshot: available.' : 'Undo snapshot: unavailable.',
      request.warning ? `Warning: ${request.warning}` : undefined,
    ].filter((value): value is string => value !== undefined).join('\n\n');

    return new Promise<boolean>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (approved: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.pending.delete(deny);
        resolvePromise(approved && !this.closed);
      };
      const deny = (): void => finish(false);
      this.pending.add(deny);
      timer = setTimeout(deny, APPROVAL_TIMEOUT_MS);

      void vscode.window.showWarningMessage(
        `[LocalBridge] ${request.action}\n\n${request.summary}`,
        { modal: true, detail: details },
        'Approve once',
        'Deny',
      ).then(
        (choice) => finish(choice === 'Approve once'),
        () => finish(false),
      );
    });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const deny of [...this.pending]) deny();
    this.pending.clear();
  }
}

interface RunningServer {
  readonly http: HttpAppResult;
  readonly server: Awaited<ReturnType<typeof startHttpServer>>;
  readonly approvalProvider: VSCodeApprovalProvider;
  readonly root: string;
  readonly port: number;
}

let running: RunningServer | undefined;
let startPromise: Promise<void> | undefined;

async function selectWorkspaceRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showErrorMessage('Open a workspace folder before starting LocalBridge.');
    return undefined;
  }
  if (folders.length === 1) return folders[0]?.uri.fsPath;

  const selected = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder,
    })),
    { placeHolder: 'Choose the workspace folder to expose through LocalBridge' },
  );
  return selected?.folder.uri.fsPath;
}

function readAppConfig(root: string) {
  const settings = vscode.workspace.getConfiguration('localbridge');
  const publicUrl = settings.get<string>('publicUrl', process.env['PUBLIC_URL'] ?? '').trim();
  if (!publicUrl) {
    throw new Error('Set localbridge.publicUrl to your stable HTTPS tunnel origin before starting LocalBridge.');
  }

  const allowedCommands = settings.get<string[]>(
    'allowedCommands',
    (process.env['ALLOWED_COMMANDS'] ?? 'node,npm,python,python3,git,pytest').split(',').map((value) => value.trim()).filter(Boolean),
  );
  const deniedCommands = settings.get<string[]>(
    'deniedCommands',
    (process.env['DENIED_COMMANDS'] ?? 'cmd,cmd.exe,powershell,powershell.exe,pwsh,pwsh.exe,bash,bash.exe,sh,sh.exe,zsh,zsh.exe').split(',').map((value) => value.trim()).filter(Boolean),
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKSPACE_ROOT: root,
    PORT: String(settings.get<number>('port', Number(process.env['PORT'] ?? 3000))),
    PUBLIC_URL: publicUrl,
    READ_ONLY: String(settings.get<boolean>('readOnly', process.env['READ_ONLY'] === 'true')),
    ENABLE_EXEC: String(settings.get<boolean>('enableExec', process.env['ENABLE_EXEC'] === 'true')),
    ALLOW_MUTATIONS_WITH_READ_SCOPE: String(
      settings.get<boolean>('allowMutationsWithReadScope', process.env['ALLOW_MUTATIONS_WITH_READ_SCOPE'] === 'true'),
    ),
    ALLOWED_COMMANDS: allowedCommands.join(','),
    DENIED_COMMANDS: deniedCommands.join(','),
    COMMAND_TIMEOUT_MS: String(settings.get<number>('commandTimeoutMs', Number(process.env['COMMAND_TIMEOUT_MS'] ?? 30000))),
  };

  return parseConfig({ argv: [], env, cwd: root }).config;
}

async function startLocalBridge(context: vscode.ExtensionContext): Promise<void> {
  if (running) {
    void vscode.window.showInformationMessage(`LocalBridge is already running on port ${running.port}.`);
    return;
  }
  if (startPromise) return startPromise;

  startPromise = (async () => {
    const root = await selectWorkspaceRoot();
    if (!root) return;

    const config = readAppConfig(root);
    const workspace = await createWorkspace(root);
    const approvalProvider = new VSCodeApprovalProvider();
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
      };
      void vscode.window.showInformationMessage(
        `LocalBridge is running for ${workspace.root} at http://127.0.0.1:${config.port}/mcp. Your HTTPS tunnel must forward to this port.`,
      );
      context.workspaceState.update('localbridge.lastWorkspace', workspace.root).then(undefined, () => undefined);
    } catch (error) {
      approvalProvider.close();
      await http.close();
      throw error;
    }
  })().finally(() => {
    startPromise = undefined;
  });

  return startPromise;
}

async function stopLocalBridge(): Promise<void> {
  const current = running;
  if (!current) {
    void vscode.window.showInformationMessage('LocalBridge is not running.');
    return;
  }
  running = undefined;
  current.approvalProvider.close();
  await current.http.close();
  await new Promise<void>((resolvePromise, reject) => {
    current.server.close((error) => error ? reject(error) : resolvePromise());
  });
  void vscode.window.showInformationMessage('LocalBridge has stopped.');
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('localbridge.start', async () => {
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
      if (running) {
        void vscode.window.showInformationMessage(
          `LocalBridge is running for ${running.root} at http://127.0.0.1:${running.port}/mcp.`,
        );
      } else {
        void vscode.window.showInformationMessage('LocalBridge is stopped.');
      }
    }),
  );
}

export async function deactivate(): Promise<void> {
  await stopLocalBridge().catch(() => undefined);
}
