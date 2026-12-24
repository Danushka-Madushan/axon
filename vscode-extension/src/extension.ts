import * as vscode from 'vscode';
import { request as httpRequest } from 'node:http';
import {
  createHttpApp,
  createWorkspace,
  emitRuntimeLog,
  formatToolInputForLog,
  parseConfig,
  startHttpServer,
} from 'axon';
import type { HttpAppResult, RuntimeLogEvent, RuntimeLogger } from 'axon';
import { ExtensionApprovalProvider } from './approval-provider.js';
import { detectCloudflaredCli, CLOUDFLARED_INSTALL_GUIDE_URL } from './tunnel/cli-detector.js';
import { TunnelCredentials } from './tunnel/credentials.js';
import { TunnelManager } from './tunnel/manager.js';
import { waitForPublicOrigin } from './tunnel/public-health.js';
import { validateHttpsOrigin } from './tunnel/url-validation.js';
import { cleanupStartupResources } from './tunnel/startup-cleanup.js';
import { NgrokProvider, validateNgrokAuthtoken } from './tunnel/providers/ngrok.js';
import { CloudflareTunnelProvider } from './tunnel/providers/cloudflare.js';
import { normalizeTunnelSettings, TUNNEL_SETTINGS_KEY, validateTunnelSettings } from './tunnel/settings.js';
import type { TunnelSettings } from './tunnel/settings.js';
import { VscodeSecretStore } from './tunnel/vscode-secrets.js';
import { localTunnelOrigin } from './tunnel/types.js';
import type { TunnelSnapshot } from './tunnel/types.js';
import { registerVscodeEditorTools } from './editor-tools.js';
import { showQuickActions } from './commands/quick-actions.js';
import {
  getSidebarViewId,
  AxonSidebarProvider,
  type SidebarSettings,
  type SidebarState,
} from './sidebar-provider.js';

const APPROVAL_TIMEOUT_MS = 60_000;
const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'pnpm', 'yarn', 'bun', 'python', 'python3', 'git', 'pytest'];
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
  readonly tunnelManager: TunnelManager;
}

function handleManagedTunnelDisconnect(providerName: string): void {
  if (ngrokDisconnectTimer) clearTimeout(ngrokDisconnectTimer);
  if (providerName === 'ngrok') {
    // ngrok reports `closed` for a lost edge connection and can subsequently
    // report `connected` when its SDK session recovers. Give that documented
    // reconnect window a short chance before shutting down the local server.
    ngrokDisconnectTimer = setTimeout(() => {
      ngrokDisconnectTimer = undefined;
      stopAfterManagedTunnelDisconnect(providerName);
    }, 8_000);
    return;
  }
  stopAfterManagedTunnelDisconnect(providerName);
}

function handleManagedTunnelReconnect(): void {
  if (ngrokDisconnectTimer) clearTimeout(ngrokDisconnectTimer);
  ngrokDisconnectTimer = undefined;
  logExtension('info', 'ngrok tunnel connection recovered.');
}

function stopAfterManagedTunnelDisconnect(providerName: string): void {
  tunnelDisconnectedDuringStartup = true;
  logExtension('error', `${providerName} disconnected. axon will stop because its managed public endpoint is no longer available.`);
  const current = running;
  if (!current) return;
  void stopAxon().catch((error: unknown) => {
    logExtension('error', `Automatic shutdown after ${providerName} disconnect failed: ${errorText(error)}`);
  });
}

async function restartAxon(context: vscode.ExtensionContext): Promise<void> {
  logExtension('info', 'Restart requested from the axon sidebar.');
  await stopAxon();
  await startAxon(context);
}

let running: RunningServer | undefined;
let startPromise: Promise<void> | undefined;
let starting = false;
let sidebar: AxonSidebarProvider | undefined;
let outputChannel: vscode.LogOutputChannel | undefined;
type ExtensionLogLevel = SidebarSettings['logLevel'];

function currentLogLevel(): ExtensionLogLevel {
  const value = vscode.workspace.getConfiguration('axon').get<string>('logLevel', 'normal');
  return value === 'minimal' || value === 'verbose' ? value : 'normal';
}

function runtimeLogMessage(event: RuntimeLogEvent, level: ExtensionLogLevel): string | undefined {
  if (level === 'verbose') return event.message;
  const invoked = event.message.match(/^MCP tool invoked: ([^ |]+)/);
  const completed = event.message.match(/^MCP tool (success|error): ([^(]+) \((\d+ms)\)/);
  const failed = event.message.match(/^MCP tool failed: ([^(]+) \((\d+ms)\)/);
  if (level === 'minimal') {
    if (invoked) return `Action invoked: ${invoked[1]}`;
    if (completed) return `Action ${completed[1] === 'error' ? 'failed' : 'completed'}: ${(completed[2] ?? 'unknown').trim()}`;
    if (failed) return `Action failed: ${(failed[1] ?? 'unknown').trim()}`;
    if (event.level === 'error' || event.level === 'warn') {
      return event.source === 'tool' ? event.message.replace(/ \| parameters:.*$/, '') : event.message;
    }
    return undefined;
  }
  if (invoked) return `Action invoked: ${invoked[1]}`;
  if (completed) return `Action ${completed[1] === 'error' ? 'failed' : 'completed'}: ${(completed[2] ?? 'unknown').trim()} (${completed[3] ?? ''})`;
  if (failed) return `Action failed: ${(failed[1] ?? 'unknown').trim()} (${failed[2] ?? ''})`;
  if (event.level === 'info' && (event.source === 'auth' || event.source === 'http')) return undefined;
  if (event.source === 'tool' && event.level === 'info') return undefined;
  return event.message;
}
let tunnelRuntimeSnapshot: TunnelSnapshot | undefined;
let tunnelCliState: { installed: boolean | null; executablePath: string | null; version: string | null; error: string | null; installGuideUrl: string | null } = {
  installed: null, executablePath: null, version: null, error: null, installGuideUrl: null,
};
let tunnelCredentialState = { ngrok: false };
let tunnelCredentialRevision = { ngrok: 0 };
let tunnelActionPromise: Promise<void> | undefined;
let tunnelHealthTimer: NodeJS.Timeout | undefined;
let tunnelHealthInFlight = false;
let tunnelDisconnectedDuringStartup = false;
let ngrokDisconnectTimer: NodeJS.Timeout | undefined;

const runtimeLogger: RuntimeLogger = (event: RuntimeLogEvent): void => {
  const channel = outputChannel;
  if (!channel) return;
  const message = runtimeLogMessage(event, currentLogLevel());
  if (!message) return;
  const line = `[${event.source.toUpperCase()}] ${message}`;
  if (event.level === 'error') channel.error(line);
  else if (event.level === 'warn') channel.warn(line);
  else channel.info(line);
};

function logExtension(level: 'info' | 'warn' | 'error', message: string): void {
  emitRuntimeLog(runtimeLogger, { level, source: 'extension', message });
}

function revealAxonOutput(): void {
  outputChannel?.show(true);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}

/** Check the loopback listener without relying on global fetch/proxy behavior. */
function checkLocalHttpListener(port: number, timeoutMs = 3_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: '/', method: 'GET' }, (response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      resolve(status);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`Local listener check timed out after ${timeoutMs}ms.`)));
    request.once('error', reject);
    request.end();
  });
}

function readSidebarSettings(): SidebarSettings {
  const settings = vscode.workspace.getConfiguration('axon');
  const allowedCommands = settings.get<string[]>(
    'allowedCommands',
    (process.env['ALLOWED_COMMANDS'] ?? DEFAULT_ALLOWED_COMMANDS.join(',')).split(',').map((value) => value.trim()).filter(Boolean),
  );
  const deniedCommands = settings.get<string[]>(
    'deniedCommands',
    (process.env['DENIED_COMMANDS'] ?? DEFAULT_DENIED_COMMANDS.join(',')).split(',').map((value) => value.trim()).filter(Boolean),
  );
  return {
    logLevel: settings.get<ExtensionLogLevel>('logLevel', 'normal'),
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

function settingsSignature(settings: SidebarSettings, tunnelSettings: TunnelSettings, credentialRevisionOverride?: number): string {
  const activeSettings = { ...settings, logLevel: undefined, publicUrl: tunnelSettings.provider === 'external' ? settings.publicUrl : '' };
  const providerSettings = tunnelSettings.provider === 'ngrok'
    ? tunnelSettings.ngrok
    : tunnelSettings.provider === 'cloudflare' ? tunnelSettings.cloudflare : {};
  const credentialRevision = credentialRevisionOverride ?? (tunnelSettings.provider === 'ngrok' ? tunnelCredentialRevision.ngrok : 0);
  return JSON.stringify({ settings: activeSettings, provider: tunnelSettings.provider, providerSettings, credentialRevision });
}

function readTunnelSettings(context: vscode.ExtensionContext): TunnelSettings {
  return normalizeTunnelSettings(context.globalState.get<unknown>(TUNNEL_SETTINGS_KEY));
}

function tunnelCredentials(context: vscode.ExtensionContext): TunnelCredentials {
  return new TunnelCredentials(new VscodeSecretStore(context.secrets));
}

async function refreshTunnelCredentialState(context: vscode.ExtensionContext): Promise<void> {
  const credentials = tunnelCredentials(context);
  const ngrok = await credentials.getNgrokToken();
  tunnelCredentialState = { ngrok: Boolean(ngrok) };
}

async function refreshTunnelCliState(context: vscode.ExtensionContext): Promise<void> {
  const settings = readTunnelSettings(context);
  if (settings.provider !== 'cloudflare') {
    tunnelCliState = { installed: null, executablePath: null, version: null, error: null, installGuideUrl: null };
    return;
  }
  const customPath = settings.cloudflare.executablePath;
  const detection = await detectCloudflaredCli(customPath ? { customPath } : {});
  tunnelCliState = {
    installed: detection.installed,
    executablePath: detection.executablePath,
    version: detection.version,
    error: detection.error,
    installGuideUrl: CLOUDFLARED_INSTALL_GUIDE_URL,
  };
}

async function createTunnelManager(
  context: vscode.ExtensionContext,
  settings: TunnelSettings,
  port: number,
  externalPublicOrigin: string,
): Promise<TunnelManager> {
  validateTunnelSettings(settings);
  const credentials = tunnelCredentials(context);
  let provider: NgrokProvider | CloudflareTunnelProvider | null = null;

  if (settings.provider === 'ngrok') {
    const authtoken = await credentials.getNgrokToken();
    if (!authtoken) throw new Error('Save your ngrok Authtoken in Connection before starting axon.');
    provider = new NgrokProvider({
      authtoken,
      ...(settings.ngrok.domainMode === 'reserved' && settings.ngrok.reservedDomain
        ? { reservedDomain: settings.ngrok.reservedDomain }
        : {}),
      logger: (level, message) => logExtension(level, `ngrok: ${message}`),
      onDisconnect: () => handleManagedTunnelDisconnect('ngrok'),
      onReconnect: handleManagedTunnelReconnect,
    });
  } else if (settings.provider === 'cloudflare') {
    const detection = await detectCloudflaredCli(settings.cloudflare.executablePath
      ? { customPath: settings.cloudflare.executablePath }
      : {});
    if (!detection.installed || !detection.executablePath) {
      throw new Error(`cloudflared CLI was not found. Install it from ${CLOUDFLARED_INSTALL_GUIDE_URL} and select Check setup. ${detection.error ?? ''}`.trim());
    }
    provider = new CloudflareTunnelProvider({
      executablePath: detection.executablePath,
      logger: (level, message) => logExtension(level, `Cloudflare Quick Tunnel: ${message}`),
      onDisconnect: () => handleManagedTunnelDisconnect('Cloudflare Quick Tunnel'),
    });
  }

  return new TunnelManager({
    provider,
    external: { publicOrigin: externalPublicOrigin },
    localPort: port,
    logger: (level, message) => logExtension(level, message),
    publicHealthCheck: async (origin) => {
      try {
        await waitForPublicOrigin(origin, { timeoutMs: 1_500, retryIntervalMs: 100, requestTimeoutMs: 1_000 });
        return true;
      } catch {
        return false;
      }
    },
  });
}

async function checkTunnelConfiguration(context: vscode.ExtensionContext): Promise<void> {
  await refreshTunnelCredentialState(context);
  const settings = readTunnelSettings(context);
  if (settings.provider === 'cloudflare') {
    await refreshTunnelCliState(context);
    if (!tunnelCliState.installed) throw new Error(tunnelCliState.error || 'cloudflared CLI is not installed.');
    validateTunnelSettings(settings);
    logExtension('info', 'cloudflared CLI is ready for Quick Tunnel.');
    return;
  }
  validateTunnelSettings(settings);
  if (settings.provider === 'external') {
    if (!readSidebarSettings().publicUrl) throw new Error('Enter the public HTTPS origin for Manual mode.');
    logExtension('info', 'Manual mode configuration is valid.');
    return;
  }
  if (!tunnelCredentialState.ngrok) throw new Error('Save an ngrok Authtoken before starting the tunnel.');
  const authtoken = await tunnelCredentials(context).getNgrokToken();
  if (!authtoken) throw new Error('Save an ngrok Authtoken before starting the tunnel.');
  await validateNgrokAuthtoken(authtoken);
  logExtension('info', 'ngrok Authtoken validation passed.');
}

function readAppConfig(root: string, publicUrlOverride?: string, settingsOverride?: SidebarSettings) {
  const settings = settingsOverride ?? readSidebarSettings();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKSPACE_ROOT: root,
    PORT: String(settings.port),
    PUBLIC_URL: publicUrlOverride ?? settings.publicUrl,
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
    throw new Error('Open a workspace folder before starting axon.');
  }
  const lastWorkspace = context.workspaceState.get<string>('axon.lastWorkspace');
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
    placeHolder: 'Choose the workspace folder to expose through axon',
  });
  return selected?.folder.uri.fsPath;
}

async function startAxon(context: vscode.ExtensionContext): Promise<void> {
  if (running) {
    logExtension('info', 'Start requested while axon is already running.');
    return;
  }
  if (startPromise) return startPromise;

  revealAxonOutput();
  if (ngrokDisconnectTimer) clearTimeout(ngrokDisconnectTimer);
  ngrokDisconnectTimer = undefined;
  tunnelDisconnectedDuringStartup = false;
  starting = true;
  void sidebar?.refresh();
  startPromise = (async () => {
    let approvalProvider: ExtensionApprovalProvider | undefined;
    let http: HttpAppResult | undefined;
    let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    let tunnelManager: TunnelManager | undefined;
    try {
      logExtension('info', 'Preparing axon and the selected tunnel provider…');
      const root = await selectWorkspaceRoot(context);
      if (!root) {
        logExtension('info', 'Server startup cancelled: no workspace was selected.');
        return;
      }

      const settings = readSidebarSettings();
      const tunnelSettings = readTunnelSettings(context);
      const credentialRevisionAtStart = tunnelSettings.provider === 'ngrok' ? tunnelCredentialRevision.ngrok : 0;
      logExtension('info', `Startup parameters: ${formatToolInputForLog({ workspace: root, settings, tunnelSettings })}`);
      const workspace = await createWorkspace(root);
      tunnelManager = await createTunnelManager(context, tunnelSettings, settings.port, settings.publicUrl);
      tunnelRuntimeSnapshot = { ...tunnelManager.getSnapshot(), state: 'starting', lastError: null };
      void sidebar?.refresh();

      // The provider's public origin must be known before OAuth issuer and
      // protected-resource URLs are constructed by createHttpApp().
      const publicOrigin = await tunnelManager.prepare();
      tunnelRuntimeSnapshot = tunnelManager.getSnapshot();
      void sidebar?.refresh();

      const config = readAppConfig(root, publicOrigin, settings);
      logExtension('info', `Workspace selected: ${root}`);
      logExtension('info', `Port: ${config.port}`);
      logExtension('info', `Public HTTPS origin: ${publicOrigin}`);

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

      logExtension('info', 'Checking the local server listener…');
      const healthStatus = await checkLocalHttpListener(config.port);
      logExtension('info', `Server self-check passed (HTTP ${healthStatus}; listener is responding).`);

      // The local HTTP server is now available, so the Cloudflare connector
      // can establish its route. ngrok was prepared earlier to discover its
      // public origin and is now checked against the live local listener.
      tunnelRuntimeSnapshot = { ...tunnelManager.getSnapshot(), state: 'starting', lastError: null };
      void sidebar?.refresh();
      await tunnelManager.start();
      if (tunnelDisconnectedDuringStartup || !(await tunnelManager.isProviderConnected())) {
        throw new Error('The managed tunnel disconnected during startup. axon was not left running.');
      }
      if (tunnelSettings.provider !== 'external') {
        try {
          const publicStatus = await waitForPublicOrigin(publicOrigin);
          logExtension('info', `Public HTTPS reachability check passed (HTTP ${publicStatus}).`);
        } catch (healthError) {
          logExtension('warn', `${errorText(healthError)} Keeping server and tunnel running while DNS propagates.`);
        }
      }
      tunnelRuntimeSnapshot = tunnelManager.getSnapshot();
      await context.workspaceState.update('axon.lastWorkspace', workspace.root);

      running = {
        http,
        server,
        approvalProvider,
        root: workspace.root,
        port: config.port,
        publicUrl: publicOrigin,
        settingsSignature: settingsSignature(settings, tunnelSettings, credentialRevisionAtStart),
        tunnelManager,
      };
      if (tunnelDisconnectedDuringStartup) {
        await stopAxon();
        throw new Error('The managed tunnel disconnected during startup. axon was stopped.');
      }
      startTunnelHealthMonitor();

      logExtension('info', 'MCP server started.');
      logExtension('info', `Workspace root: ${workspace.root}`);
      logExtension('info', `Local MCP connector: http://127.0.0.1:${config.port}/mcp`);
      logExtension('info', `Public MCP endpoint: ${publicOrigin.replace(/\/$/, '')}/mcp`);
      if (tunnelSettings.provider !== 'external') {
        logExtension('info', `${tunnelSettings.provider} tunnel connected and forwarding to http://127.0.0.1:${config.port}.`);
      } else {
        logExtension('info', 'Manual mode active.');
      }
      revealAxonOutput();
    } catch (error) {
      logExtension('error', `Server startup failed: ${errorText(error)}`);
      const failedSnapshot = tunnelManager?.getSnapshot();
      await cleanupStartupResources([
        ...(approvalProvider ? [{ label: 'approval queue', run: () => approvalProvider!.close() }] : []),
        ...(tunnelManager ? [{ label: 'managed tunnel', run: () => tunnelManager!.stop() }] : []),
        ...(http ? [{ label: 'HTTP app', run: () => http!.close() }] : []),
        ...(server ? [{
          label: 'local HTTP listener',
          run: () => new Promise<void>((resolvePromise, reject) => {
            server!.close((closeError) => closeError ? reject(closeError) : resolvePromise());
          }),
        }] : []),
      ], (label, cleanupError) => {
        logExtension('error', `Startup rollback could not clean up ${label}: ${errorText(cleanupError)}`);
      });
      if (tunnelManager) {
        const stoppedSnapshot = tunnelManager.getSnapshot();
        tunnelRuntimeSnapshot = failedSnapshot?.state === 'failed'
          ? failedSnapshot
          : { ...stoppedSnapshot, state: 'failed', lastError: errorText(error) };
      }
      throw error;
    }
  })().finally(() => {
    starting = false;
    startPromise = undefined;
    void sidebar?.refresh();
  });

  return startPromise;
}

async function stopAxon(): Promise<void> {
  const current = running;
  if (ngrokDisconnectTimer) clearTimeout(ngrokDisconnectTimer);
  ngrokDisconnectTimer = undefined;
  if (!current) {
    logExtension('info', 'Stop requested while axon is not running.');
    return;
  }
  logExtension('info', 'Stopping axon server…');
  stopTunnelHealthMonitor();
  running = undefined;
  current.approvalProvider.close();
  try {
    try {
      try {
        tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'stopping' };
        void sidebar?.refresh();
        await current.tunnelManager.stop();
      } finally {
        tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
      }
    } finally {
      try {
        await current.http.close();
      } finally {
        await new Promise<void>((resolvePromise, reject) => {
          current.server.close((error) => error ? reject(error) : resolvePromise());
        });
      }
    }
    logExtension('info', 'MCP server and managed tunnel stopped.');
  } catch (error) {
    logExtension('error', `Server shutdown failed: ${errorText(error)}`);
    throw error;
  } finally {
    void sidebar?.refresh();
  }
}

async function startTunnelCore(context: vscode.ExtensionContext): Promise<void> {
  const current = running;
  if (!current) {
    await startAxon(context);
    return;
  }
  if (current.settingsSignature !== settingsSignature(readSidebarSettings(), readTunnelSettings(context))) {
    await restartAxon(context);
    return;
  }
  if (current.tunnelManager.getSnapshot().state === 'connected') return;
  try {
    await current.tunnelManager.stop();
    tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'starting', lastError: null };
    void sidebar?.refresh();
    const publicOrigin = await current.tunnelManager.prepare();
    tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
    if (publicOrigin !== current.publicUrl) {
      logExtension('warn', 'The provider returned a different public origin. Restarting axon so OAuth issuer metadata stays consistent.');
      await restartAxon(context);
      return;
    }
    tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'starting', lastError: null };
    void sidebar?.refresh();
    await current.tunnelManager.start();
    try {
      await waitForPublicOrigin(publicOrigin);
    } catch (healthError) {
      logExtension('warn', `${errorText(healthError)} Keeping tunnel running while DNS propagates.`);
    }
    tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
    logExtension('info', `${tunnelRuntimeSnapshot.provider} tunnel connected.`);
  } catch (error) {
    await current.tunnelManager.stop().catch((stopError: unknown) => {
      logExtension('error', `Tunnel rollback failed: ${errorText(stopError)}`);
    });
    tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'failed', lastError: errorText(error) };
    throw error;
  } finally {
    void sidebar?.refresh();
  }
}

async function stopTunnelCore(): Promise<void> {
  // A managed tunnel is part of the axon remote endpoint. Stopping it
  // independently would leave a misleading, unreachable server running.
  await stopAxon();
}

async function restartTunnelCore(context: vscode.ExtensionContext): Promise<void> {
  const current = running;
  if (!current) {
    await startAxon(context);
    return;
  }
  if (current.settingsSignature !== settingsSignature(readSidebarSettings(), readTunnelSettings(context))) {
    await restartAxon(context);
    return;
  }
  try {
    await current.tunnelManager.stop();
    tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
    const publicOrigin = await current.tunnelManager.prepare();
    tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
    if (publicOrigin !== current.publicUrl) {
      logExtension('warn', 'The provider public origin changed. Restarting axon to update its OAuth issuer.');
      await restartAxon(context);
      return;
    }
    tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'starting', lastError: null };
    void sidebar?.refresh();
    await current.tunnelManager.start();
    try {
      await waitForPublicOrigin(publicOrigin);
    } catch (healthError) {
      logExtension('warn', `${errorText(healthError)} Keeping tunnel running while DNS propagates.`);
    }
    tunnelRuntimeSnapshot = current.tunnelManager.getSnapshot();
    logExtension('info', 'Managed tunnel restarted.');
  } catch (error) {
    await current.tunnelManager.stop().catch((stopError: unknown) => {
      logExtension('error', `Tunnel rollback failed: ${errorText(stopError)}`);
    });
    tunnelRuntimeSnapshot = { ...current.tunnelManager.getSnapshot(), state: 'failed', lastError: errorText(error) };
    throw error;
  } finally {
    void sidebar?.refresh();
  }
}

function stopTunnelHealthMonitor(): void {
  if (tunnelHealthTimer) clearInterval(tunnelHealthTimer);
  tunnelHealthTimer = undefined;
  tunnelHealthInFlight = false;
}

function startTunnelHealthMonitor(): void {
  stopTunnelHealthMonitor();
  const timer = setInterval(() => {
    if (tunnelHealthInFlight) return;
    const current = running;
    if (!current) return;
    const currentSnapshot = current.tunnelManager.getSnapshot();
    if (!currentSnapshot.managed || (currentSnapshot.state !== 'connected' && currentSnapshot.state !== 'failed')) return;
    const previousState = currentSnapshot.state;
    tunnelHealthInFlight = true;
    void current.tunnelManager.refreshHealth().then((snapshot) => {
      if (tunnelHealthTimer !== timer) return;
      tunnelRuntimeSnapshot = snapshot;
      if (snapshot.state !== previousState) {
        logExtension(snapshot.state === 'connected' ? 'info' : 'warn',
          snapshot.state === 'connected'
            ? `${snapshot.provider} tunnel connectivity recovered.`
            : `${snapshot.provider} tunnel health check failed: ${snapshot.lastError ?? 'not connected'}`);
      }
      void sidebar?.refresh();
      if (snapshot.state === 'failed') {
        void current.tunnelManager.isProviderConnected().then((connected) => {
          if (!connected && running === current) {
            logExtension('error', 'The managed tunnel is no longer connected. Stopping axon to avoid leaving a dead public endpoint.');
            void stopAxon().catch((error: unknown) => logExtension('error', `Automatic shutdown after tunnel loss failed: ${errorText(error)}`));
          }
        });
      }
    }).catch((error: unknown) => {
      if (tunnelHealthTimer !== timer) return;
      logExtension('warn', `Tunnel health monitor failed: ${errorText(error)}`);
    }).finally(() => {
      if (tunnelHealthTimer === timer) tunnelHealthInFlight = false;
    });
  }, 5_000);
  tunnelHealthTimer = timer;
}

function serializeTunnelAction(operation: () => Promise<void>): Promise<void> {
  if (tunnelActionPromise) return tunnelActionPromise;
  tunnelActionPromise = operation().finally(() => {
    tunnelActionPromise = undefined;
    void sidebar?.refresh();
  });
  return tunnelActionPromise;
}

function startTunnel(context: vscode.ExtensionContext): Promise<void> {
  return serializeTunnelAction(() => startTunnelCore(context));
}
function stopTunnel(): Promise<void> {
  return serializeTunnelAction(() => stopTunnelCore());
}
function restartTunnel(context: vscode.ExtensionContext): Promise<void> {
  return serializeTunnelAction(() => restartTunnelCore(context));
}

function createIdleTunnelSnapshot(tunnelSettings: TunnelSettings, settings: SidebarSettings): TunnelSnapshot {
  let state: TunnelSnapshot['state'] = 'not-configured';
  if (tunnelSettings.provider === 'external') state = settings.publicUrl ? 'configured' : 'not-configured';
  else if (tunnelSettings.provider === 'ngrok') state = tunnelCredentialState.ngrok ? 'configured' : 'needs-authentication';
  else if (tunnelCliState.installed === false) state = 'cli-missing';
  else if (tunnelCliState.installed === true) state = 'configured';
  let localOrigin = `http://127.0.0.1:${settings.port}`;
  try { localOrigin = localTunnelOrigin(settings.port); } catch { /* Invalid port is reported by the server settings validator. */ }
  return {
    provider: tunnelSettings.provider,
    state,
    publicOrigin: tunnelSettings.provider === 'external' && settings.publicUrl ? settings.publicUrl : null,
    localOrigin,
    managed: tunnelSettings.provider !== 'external',
    lastError: null,
    lastConnectedAt: null,
  };
}

function getSidebarState(context: vscode.ExtensionContext): SidebarState {
  const settings = readSidebarSettings();
  const tunnelSettings = readTunnelSettings(context);
  const current = running;
  const snapshot = tunnelRuntimeSnapshot ?? current?.tunnelManager.getSnapshot() ?? createIdleTunnelSnapshot(tunnelSettings, settings);
  const activePublicUrl = tunnelSettings.provider === 'external'
    ? settings.publicUrl
    : current && snapshot.state === 'connected' ? current.publicUrl : null;
  const publicEndpoint = activePublicUrl
    ? `${activePublicUrl.replace(/\/$/, '')}/mcp`
    : null;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const lastWorkspace = context.workspaceState.get<string>('axon.lastWorkspace');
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
      restartRequired: current !== undefined && current.settingsSignature !== settingsSignature(settings, tunnelSettings),
      turboMode: current?.approvalProvider.isTurboModeEnabled() ?? false,
    },
    settings,
    tunnel: {
      settings: tunnelSettings,
      snapshot,
      cli: tunnelCliState,
      credentials: tunnelCredentialState,
    },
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
  if (starting) throw new Error('Wait for axon startup to finish before changing server settings.');
  if (!Number.isInteger(next.port) || next.port < 1 || next.port > 65_535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }
  if (!Number.isInteger(next.commandTimeoutMs) || next.commandTimeoutMs < 1_000 || next.commandTimeoutMs > 120_000) {
    throw new Error('Command timeout must be between 1000 and 120000 milliseconds.');
  }
  const publicUrl = next.publicUrl.trim() ? validateHttpsOrigin(next.publicUrl) : '';

  const allowedCommands = parseCommandList(next.allowedCommands, 'Allowed commands');
  const deniedCommands = parseCommandList(next.deniedCommands, 'Denied commands');
  const configuration = vscode.workspace.getConfiguration('axon');
  const previous = readSidebarSettings();
  const settingKeys = [
    'logLevel', 'port', 'publicUrl', 'readOnly', 'enableExec', 'allowMutationsWithReadScope',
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
  if (changedKeys.includes('logLevel')) updates.push(configuration.update('logLevel', next.logLevel, target));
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
  const changedValues = Object.fromEntries(changedKeys.map((key) => [key, key === 'publicUrl' ? publicUrl : next[key]]));
  logExtension('info', `Settings updated: ${formatToolInputForLog(changedValues)}`);
}

async function selectTunnelProvider(context: vscode.ExtensionContext, provider: 'external' | 'ngrok' | 'cloudflare'): Promise<void> {
  if (starting) throw new Error('Wait for axon startup to finish before changing the provider.');
  const current = readTunnelSettings(context);
  await context.globalState.update(TUNNEL_SETTINGS_KEY, { ...current, provider });
  tunnelRuntimeSnapshot = undefined;
  await refreshTunnelCliState(context);
  await refreshTunnelCredentialState(context);
  logExtension('info', `Tunnel provider selected: ${formatToolInputForLog({ provider })}`);
}

async function saveTunnelSettings(context: vscode.ExtensionContext, next: TunnelSettings): Promise<void> {
  if (starting) throw new Error('Wait for axon startup to finish before changing tunnel settings.');
  validateTunnelSettings(next);
  await context.globalState.update(TUNNEL_SETTINGS_KEY, next);
  tunnelRuntimeSnapshot = undefined;
  await refreshTunnelCliState(context);
  await refreshTunnelCredentialState(context);
  logExtension('info', `Tunnel provider settings saved: ${formatToolInputForLog(next)}`);
}

async function saveTunnelCredential(context: vscode.ExtensionContext, provider: 'ngrok', credential: string): Promise<void> {
  if (starting) throw new Error('Wait for axon startup to finish before replacing tunnel credentials.');
  if (running && running.tunnelManager.getSnapshot().provider === provider) {
    await stopAxon();
  }
  const credentials = tunnelCredentials(context);
  // Replacing a token is an explicit credential rotation. Clear the previous
  // value first so a rejected replacement can never silently keep using it.
  await credentials.removeNgrokToken();
  delete process.env['NGROK_AUTHTOKEN'];
  tunnelCredentialRevision.ngrok += 1;
  tunnelRuntimeSnapshot = undefined;
  await refreshTunnelCredentialState(context);
  try {
    await validateNgrokAuthtoken(credential);
  } catch (error) {
    logExtension('warn', 'The replacement ngrok Authtoken could not be validated; the previous saved token was cleared.');
    throw new Error(`ngrok could not validate this Authtoken. The previous saved token was cleared, so axon will not silently reuse it. ${errorText(error)}`);
  }
  await credentials.saveNgrokToken(credential);
  tunnelCredentialRevision.ngrok += 1;
  tunnelRuntimeSnapshot = undefined;
  await refreshTunnelCredentialState(context);
  logExtension('info', `Tunnel credential saved: ${formatToolInputForLog({ provider, credential: '[REDACTED; stored in VS Code SecretStorage]' })}`);
}

async function requestTunnelCredential(context: vscode.ExtensionContext, provider: 'ngrok'): Promise<boolean> {
  const credential = await vscode.window.showInputBox({
    title: 'Save ngrok Authtoken',
    prompt: 'Enter the ngrok Authtoken. It will be stored directly in VS Code SecretStorage.',
    placeHolder: 'Credential value',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value.trim()) return 'Credential cannot be empty.';
      if (value.length > 4096 || /[\r\n\0]/.test(value)) return 'Credential must be a single-line value under 4096 characters.';
      return undefined;
    },
  });
  if (credential === undefined) return false;
  await saveTunnelCredential(context, provider, credential);
  return true;
}

async function removeTunnelCredential(context: vscode.ExtensionContext, provider: 'ngrok'): Promise<void> {
  if (starting) throw new Error('Wait for axon startup to finish before removing tunnel credentials.');
  if (running && running.tunnelManager.getSnapshot().provider === provider) {
    await stopAxon();
  }
  const credentials = tunnelCredentials(context);
  await credentials.removeNgrokToken();
  // Also clear the legacy ngrok environment fallback. It must never silently
  // authenticate a new session after the user explicitly removes the token.
  delete process.env['NGROK_AUTHTOKEN'];
  tunnelCredentialRevision.ngrok += 1;
  tunnelRuntimeSnapshot = undefined;
  await refreshTunnelCredentialState(context);
  logExtension('info', `Tunnel credential removed: ${formatToolInputForLog({ provider })}`);
}

async function setTurboMode(enabled: boolean): Promise<boolean> {
  const current = running;
  if (!current) {
    if (enabled) throw new Error('Start axon before enabling Turbo Mode.');
    return false;
  }
  if (!enabled) {
    const active = current.approvalProvider.setTurboMode(false);
    logExtension('info', 'Turbo Mode disabled for the active session.');
    return active;
  }
  const settings = readSidebarSettings();
  if (settings.readOnly) {
    throw new Error('Turbo Mode cannot bypass read-only mode. Turn off read-only mode first.');
  }
  const choice = await vscode.window.showWarningMessage(
    'Enable Turbo Mode for this session?',
    {
      modal: true,
      detail: 'Eligible operations will run without per-operation approval prompts. Read-only mode, execution policy, OAuth scopes, workspace boundaries, protected paths, command allow/deny rules, and timeouts remain enforced. OAuth connection requests still require manual approval.',
    },
    'Enable Turbo Mode',
  );
  if (choice !== 'Enable Turbo Mode') {
    return current.approvalProvider.isTurboModeEnabled();
  }
  if (running !== current) {
    throw new Error('The axon session changed before Turbo Mode could be enabled.');
  }
  if (readSidebarSettings().readOnly) {
    throw new Error('Turbo Mode cannot bypass read-only mode. Turn off read-only mode first.');
  }
  const active = current.approvalProvider.setTurboMode(true);
  if (active) {
    logExtension('warn', 'Turbo Mode enabled for the active session.');
  }
  return active;
}

async function checkTunnelCli(context: vscode.ExtensionContext): Promise<void> {
  await refreshTunnelCliState(context);
  const provider = readTunnelSettings(context).provider;
  if (provider !== 'external') {
    logExtension(tunnelCliState.installed ? 'info' : 'warn',
      tunnelCliState.installed
        ? `${provider} CLI detected: ${tunnelCliState.version ?? tunnelCliState.executablePath ?? 'version unavailable'}.`
        : `${provider} CLI was not found. ${tunnelCliState.installGuideUrl ?? ''}`);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel('axon', { log: true });
  context.subscriptions.push(outputChannel);
  logExtension('info', 'axon VS Code extension activated.');

  await refreshTunnelCredentialState(context);
  await refreshTunnelCliState(context);

  sidebar = new AxonSidebarProvider(context.extensionUri, {
    getState: () => getSidebarState(context),
    start: () => startAxon(context),
    stop: () => stopAxon(),
    restart: () => restartAxon(context),
    startTunnel: () => startTunnel(context),
    stopTunnel: () => stopTunnel(),
    restartTunnel: () => restartTunnel(context),
    saveSettings: saveSidebarSettings,
    saveTunnelSettings: (settings) => saveTunnelSettings(context, settings),
    selectTunnelProvider: (provider) => selectTunnelProvider(context, provider),
    requestTunnelCredential: (provider) => requestTunnelCredential(context, provider),
    removeTunnelCredential: (provider) => removeTunnelCredential(context, provider),
    checkTunnelCli: () => checkTunnelCli(context),
    checkTunnelConfiguration: () => checkTunnelConfiguration(context),
    setTurboMode: (enabled) => setTurboMode(enabled),
    resolveApproval: (id, approved) => running?.approvalProvider.resolve(id, approved) ?? false,
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(getSidebarViewId(), sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('axon')) void sidebar?.refresh();
    }),
    vscode.commands.registerCommand('axon.start', async () => {
      sidebar?.reveal();
      try {
        await startAxon(context);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown startup error.';
        void vscode.window.showErrorMessage(`axon could not start: ${message}`);
      }
    }),
    vscode.commands.registerCommand('axon.stop', async () => {
      try {
        await stopAxon();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown shutdown error.';
        void vscode.window.showErrorMessage(`axon shutdown warning: ${message}`);
      }
    }),
    vscode.commands.registerCommand('axon.status', () => {
      sidebar?.reveal();
      const message = running
        ? `axon is running for ${running.root} on port ${running.port}.`
        : starting ? 'axon is starting.' : 'axon is stopped.';
      void vscode.window.showInformationMessage(message);
    }),
    vscode.commands.registerCommand('axon.showOutput', () => {
      outputChannel?.show(true);
    }),
    vscode.commands.registerCommand('axon.quickActions', () => {
      showQuickActions({
        getState: () => getSidebarState(context),
        start: () => serializeTunnelAction(() => startAxon(context)),
        stop: () => serializeTunnelAction(() => stopAxon()),
        restart: () => serializeTunnelAction(() => restartAxon(context)),
        setTurboMode,
        revealControlCenter: () => sidebar?.reveal(),
        showStatus: () => {
          sidebar?.reveal();
          const state = getSidebarState(context);
          const message = state.server.status === 'running'
            ? `axon is running for ${state.server.workspace ?? 'the selected workspace'} on port ${state.server.port}.`
            : state.server.status === 'starting' ? 'axon is starting.' : 'axon is stopped.';
          void vscode.window.showInformationMessage(message);
        },
        showOutput: revealAxonOutput,
        logError: (message) => logExtension('error', message),
      });
    }),
  );
  void sidebar.refresh();
}

export async function deactivate(): Promise<void> {
  logExtension('info', 'Deactivating axon extension.');
  stopTunnelHealthMonitor();
  await tunnelActionPromise?.catch(() => undefined);
  await startPromise?.catch(() => undefined);
  await stopAxon().catch(() => undefined);
  sidebar = undefined;
}
