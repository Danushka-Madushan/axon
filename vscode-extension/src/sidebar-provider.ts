import * as vscode from 'vscode';
import { isTurboModeToggleMessage, type PendingApprovalSnapshot } from './approval-provider.js';
import type { TunnelSettings } from './tunnel/settings.js';
import type { TunnelSnapshot } from './tunnel/types.js';

export interface SidebarSettings {
  readonly logLevel: 'minimal' | 'normal' | 'verbose';
  readonly port: number;
  readonly publicUrl: string;
  readonly readOnly: boolean;
  readonly enableExec: boolean;
  readonly allowMutationsWithReadScope: boolean;
  readonly commandTimeoutMs: number;
  readonly allowedCommands: string;
  readonly deniedCommands: string;
}

export interface SidebarState {
  readonly server: {
    readonly status: 'running' | 'starting' | 'stopped';
    readonly workspace: string | null;
    readonly port: number;
    readonly localEndpoint: string | null;
    readonly publicEndpoint: string | null;
    readonly restartRequired: boolean;
    readonly turboMode: boolean;
  };
  readonly settings: SidebarSettings;
  readonly tunnel: {
    readonly settings: TunnelSettings;
    readonly snapshot: TunnelSnapshot;
    readonly cli: { readonly installed: boolean | null; readonly executablePath: string | null; readonly version: string | null; readonly error: string | null; readonly installGuideUrl: string | null };
    readonly credentials: { readonly ngrok: boolean };
  };
  readonly approvals: readonly PendingApprovalSnapshot[];
}

export interface SidebarActions {
  getState(): SidebarState;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  startTunnel(): Promise<void>;
  stopTunnel(): Promise<void>;
  restartTunnel(): Promise<void>;
  saveSettings(settings: SidebarSettings): Promise<void>;
  saveTunnelSettings(settings: TunnelSettings): Promise<void>;
  selectTunnelProvider(provider: 'external' | 'ngrok' | 'cloudflare'): Promise<void>;
  requestTunnelCredential(provider: 'ngrok'): Promise<boolean>;
  removeTunnelCredential(provider: 'ngrok'): Promise<void>;
  checkTunnelCli(): Promise<void>;
  checkTunnelConfiguration(): Promise<void>;
  setTurboMode(enabled: boolean): Promise<boolean>;
  resolveApproval(id: string, approved: boolean): boolean;
}

interface WebviewMessage {
  readonly type?: unknown;
  readonly action?: unknown;
  readonly id?: unknown;
  readonly approved?: unknown;
  readonly enabled?: unknown;
  readonly settings?: unknown;
  readonly tunnelSettings?: unknown;
  readonly provider?: unknown;
}

const VIEW_ID = 'axon.sidebar';

export class AxonSidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  public constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly actions: SidebarActions,
  ) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };
    view.webview.html = this.getHtml(view.webview);
    view.webview.onDidReceiveMessage((message: WebviewMessage) => {
      void this.handleMessage(message);
    });
    void this.refresh();
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
  }

  public async refresh(): Promise<void> {
    const view = this.view;
    if (!view) return;
    await view.webview.postMessage({ type: 'state', state: this.actions.getState() });
  }

  public reveal(): void {
    if (this.view) {
      this.view.show(true);
      return;
    }
    void vscode.commands.executeCommand('workbench.view.extension.axon');
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') return;
    try {
      switch (message.type) {
        case 'refresh':
          await this.refresh();
          return;
        case 'action':
          if (message.action === 'start') await this.actions.start();
          else if (message.action === 'stop') await this.actions.stop();
          else if (message.action === 'restart') await this.actions.restart();
          else if (message.action === 'startTunnel') await this.actions.startTunnel();
          else if (message.action === 'stopTunnel') await this.actions.stopTunnel();
          else if (message.action === 'restartTunnel') await this.actions.restartTunnel();
          else if (message.action === 'copyLocal') await this.copyEndpoint('localEndpoint');
          else if (message.action === 'copyPublic') await this.copyEndpoint('publicEndpoint');
          else if (message.action === 'copyTarget') {
            const port = this.actions.getState().server.port;
            await vscode.env.clipboard.writeText(`http://127.0.0.1:${port}`);
            this.sendNotice('Tunnel target copied.');
          }
          else if (message.action === 'openPublic') await this.openPublicEndpoint();
          else if (message.action === 'checkTunnelCli') {
            await this.actions.checkTunnelCli();
            const cli = this.actions.getState().tunnel.cli;
            if (cli.installed) this.sendNotice('Tunnel CLI is ready.');
            else this.sendError('Tunnel CLI was not found. Use the official installation guide, then select Check CLI again.');
          }
          else if (message.action === 'checkTunnelConfiguration') {
            await this.actions.checkTunnelConfiguration();
            this.sendNotice('Local configuration checks passed. Provider write permissions are verified during provisioning.');
          }
          else if (message.action === 'openTunnelInstallGuide') await this.openTunnelInstallGuide();
          else if (message.action === 'removeNgrokCredential') {
            await this.actions.removeTunnelCredential('ngrok');
            this.sendNotice('ngrok credential removed.');
          }
          break;
        case 'approval':
          if (typeof message.id === 'string' && message.id.length <= 64 && typeof message.approved === 'boolean') {
            if (!this.actions.resolveApproval(message.id, message.approved)) {
              this.sendError('This approval has already expired or was resolved.');
            }
          }
          break;
        case 'setTurboMode':
          if (!isTurboModeToggleMessage(message)) {
            this.sendError('Invalid Turbo Mode request.');
            return;
          }
          {
            const active = await this.actions.setTurboMode(message.enabled);
            if (message.enabled && active) {
              this.sendWarning('Turbo Mode is On. Eligible operations run without approval prompts; existing restrictions stay enforced.');
            } else if (!message.enabled && !active) {
              this.sendNotice('Turbo Mode is Off. Approval prompts restored.');
            }
          }
          break;
        case 'selectProvider':
          if (message.provider !== 'external' && message.provider !== 'ngrok' && message.provider !== 'cloudflare') {
            this.sendError('Select a supported provider first.');
            return;
          }
          await this.actions.selectTunnelProvider(message.provider);
          this.sendNotice(`Provider switched to ${message.provider === 'cloudflare' ? 'Cloudflare' : message.provider === 'ngrok' ? 'ngrok' : 'Manual'}.`);
          break;
        case 'saveTunnelSettings':
          if (!isTunnelSettings(message.tunnelSettings)) {
            this.sendError('Tunnel settings were invalid. Review the provider fields and try again.');
            return;
          }
          await this.actions.saveTunnelSettings(message.tunnelSettings);
          this.sendWarning('Tunnel settings saved. Restart axon to apply provider changes.');
          break;
        case 'saveConnection':
          if (!isSidebarSettings(message.settings) || !isTunnelSettings(message.tunnelSettings)) {
            this.sendError('The connection settings were invalid. Review the values and try again.');
            return;
          }
          {
            const state = this.actions.getState();
            const serverRunning = state.server.status !== 'stopped';
            await this.actions.saveTunnelSettings(message.tunnelSettings);
            await this.actions.saveSettings(message.settings);
            if (serverRunning) {
              this.sendWarning('Connection saved. Restart axon to apply changes.');
            } else {
              this.sendNotice('Connection saved.');
            }
          }
          break;
        case 'requestTunnelCredential':
          if (message.provider !== 'ngrok') {
            this.sendError('Only ngrok requires a token.');
            return;
          }
          if (await this.actions.requestTunnelCredential('ngrok')) {
            this.sendNotice('Credential saved securely in VS Code. The secret is not sent through the webview.');
          }
          break;
        case 'saveSettings':
          if (!isSidebarSettings(message.settings)) {
            this.sendError('The settings were invalid. Review the values and try again.');
            return;
          }
          {
            const state = this.actions.getState();
            const previous = state.settings;
            const serverRunning = state.server.status !== 'stopped';
            const connectionChanged = message.settings.port !== previous.port
              || message.settings.publicUrl !== previous.publicUrl;
            await this.actions.saveSettings(message.settings);
            const label = connectionChanged ? 'Connection saved.' : 'Settings saved.';
            if (serverRunning) {
              this.sendWarning(`${label} Restart the server to apply changes.`);
            } else {
              this.sendNotice(label);
            }
          }
          break;
        default:
          return;
      }
      await this.refresh();
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The requested action could not be completed.';
      if (/invalid url|public_url is required/i.test(detail)) {
        this.sendError('A public HTTPS URL is missing or invalid. Configure your tunnel URL to start axon.', 'configureConnection');
      } else if (/eaddrinuse/i.test(detail)) {
        this.sendError(`Port ${this.actions.getState().server.port} is already in use. Change the local port in Connection settings or stop the other process.`);
      } else {
        this.sendError(detail);
      }
      await this.refresh();
    }
  }

  private async copyEndpoint(key: 'localEndpoint' | 'publicEndpoint'): Promise<void> {
    const state = this.actions.getState();
    const endpoint = key === 'localEndpoint'
      ? state.server.localEndpoint ?? `http://127.0.0.1:${state.server.port}/mcp`
      : state.server.publicEndpoint;
    if (!endpoint) throw new Error('Start the server and configure its public URL first.');
    await vscode.env.clipboard.writeText(endpoint);
    this.sendNotice('MCP endpoint copied to the clipboard.');
  }

  private async openTunnelInstallGuide(): Promise<void> {
    const url = this.actions.getState().tunnel.cli.installGuideUrl;
    if (!url) throw new Error('No installation guide is available for Manual mode.');
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('Only an official HTTPS installation guide can be opened.');
    await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
  }

  private async openPublicEndpoint(): Promise<void> {
    const endpoint = this.actions.getState().server.publicEndpoint;
    if (!endpoint) throw new Error('Configure a public HTTPS URL first.');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Only a valid public HTTPS endpoint can be opened.');
    }
    await vscode.env.openExternal(vscode.Uri.parse(url.toString()));
  }

  private sendError(message: string, action?: string): void {
    void this.view?.webview.postMessage({ type: 'error', message, ...(action ? { action } : {}) });
  }

  private sendWarning(message: string): void {
    void this.view?.webview.postMessage({ type: 'warning', message });
  }

  private sendNotice(message: string): void {
    void this.view?.webview.postMessage({ type: 'notice', message });
  }

  private getHtml(webview: vscode.Webview): string {
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'sidebar.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'sidebar.js'));
    const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource}; img-src data:;`;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" href="${styleUri}">
  <title>axon</title>
</head>
<body>
  <nav class="tabs" role="tablist" aria-label="axon navigation">
    <button class="tab active" id="tab-overview" type="button" role="tab" aria-selected="true" aria-controls="page-overview" aria-label="Home" title="Home" data-tab="overview">
      <svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor"><path d="M9 17.25a.75.75 0 0 0 0 1.5h6a.75.75 0 0 0 0-1.5z"/><path fill-rule="evenodd" d="M12 1.25c-.708 0-1.351.203-2.05.542c-.674.328-1.454.812-2.427 1.416L5.456 4.491c-.92.572-1.659 1.03-2.227 1.465c-.589.45-1.041.91-1.368 1.507c-.326.595-.472 1.229-.543 1.978c-.068.725-.068 1.613-.068 2.726v1.613c0 1.904 0 3.407.153 4.582c.156 1.205.486 2.178 1.23 2.947c.747.773 1.697 1.119 2.875 1.282c1.14.159 2.598.159 4.434.159h4.116c1.836 0 3.294 0 4.434-.159c1.177-.163 2.128-.509 2.876-1.282c.743-.769 1.073-1.742 1.23-2.947c.152-1.175.152-2.678.152-4.582v-1.613c0-1.113 0-2-.068-2.726c-.07-.75-.217-1.383-.543-1.978c-.327-.597-.78-1.056-1.368-1.507c-.568-.436-1.306-.893-2.227-1.465l-2.067-1.283c-.973-.604-1.753-1.088-2.428-1.416c-.697-.34-1.34-.542-2.049-.542M8.28 4.504c1.015-.63 1.73-1.072 2.327-1.363c.581-.283.993-.391 1.393-.391s.812.108 1.393.391c.598.29 1.312.733 2.327 1.363l2 1.241c.961.597 1.636 1.016 2.14 1.402c.489.375.77.684.963 1.036c.193.353.306.766.365 1.398c.061.648.062 1.465.062 2.623v1.521c0 1.97-.002 3.376-.14 4.443c-.136 1.048-.393 1.656-.82 2.099c-.425.439-1.003.7-2.004.839c-1.026.142-2.379.144-4.286.144h-4c-1.908 0-3.26-.002-4.286-.144c-1.001-.14-1.579-.4-2.003-.84c-.428-.442-.685-1.05-.82-2.098c-.14-1.067-.141-2.472-.141-4.443v-1.521c0-1.158 0-1.975.062-2.623c.059-.632.172-1.045.365-1.398c.193-.352.474-.661.964-1.036c.503-.386 1.178-.805 2.139-1.402z" clip-rule="evenodd"/></g></svg>
    </button>
    <button class="tab" id="tab-connections" type="button" role="tab" aria-selected="false" aria-controls="page-connections" aria-label="Connection" title="Connection" data-tab="connections">
      <svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M12 1.25a7.114 7.114 0 0 0-7.106 6.785a4.388 4.388 0 0 0 .86 8.709h5.496v2.634a2.26 2.26 0 0 0-1.372 1.372H5a.75.75 0 0 0 0 1.5h4.878a2.25 2.25 0 0 0 4.244 0H19a.75.75 0 0 0 0-1.5h-4.878a2.26 2.26 0 0 0-1.372-1.372v-2.634h4.583l.122.001a5.295 5.295 0 0 0 1.364-10.413A7.12 7.12 0 0 0 12 1.25M6.386 8.364A5.614 5.614 0 0 1 17.478 7.13a.75.75 0 0 0 .608.576a3.797 3.797 0 0 1-.726 7.538H5.722l-.086.001a2.886 2.886 0 0 1 0-5.773h.01a.75.75 0 0 0 .75-.791a6 6 0 0 1-.01-.317M12 20.75a.75.75 0 1 1 0 1.5a.75.75 0 0 1 0-1.5" clip-rule="evenodd"/></svg>
    </button>
    <button class="tab" id="tab-approvals" type="button" role="tab" aria-selected="false" aria-controls="page-approvals" aria-label="Approvals" title="Approvals" data-tab="approvals">
      <svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M7.263 3.259A2.25 2.25 0 0 1 9.5 1.25h5a2.25 2.25 0 0 1 2.237 2.009c.763.015 1.423.055 1.987.158c.758.14 1.403.405 1.928.93c.602.602.86 1.36.982 2.26c.116.866.116 1.969.116 3.336v6.11c0 1.368 0 2.47-.116 3.337c-.122.9-.38 1.658-.982 2.26s-1.36.86-2.26.982c-.867.116-1.97.116-3.337.116h-6.11c-1.367 0-2.47 0-3.337-.116c-.9-.121-1.658-.38-2.26-.982s-.86-1.36-.981-2.26c-.117-.867-.117-1.97-.117-3.337v-6.11c0-1.367 0-2.47.117-3.336c.12-.9.38-1.658.981-2.26c.525-.525 1.17-.79 1.928-.93c.564-.103 1.224-.143 1.987-.158m.002 1.5c-.718.015-1.272.052-1.718.134c-.566.104-.895.27-1.138.514c-.277.277-.457.666-.556 1.4c-.101.755-.103 1.756-.103 3.191v6c0 1.436.002 2.437.103 3.192c.099.734.28 1.122.556 1.4c.277.276.665.457 1.4.555c.754.102 1.756.103 3.191.103h6c1.435 0 2.436-.001 3.192-.103c.734-.098 1.122-.279 1.399-.556c.277-.276.457-.665.556-1.399c.101-.755.103-1.756.103-3.192v-6c0-1.435-.002-2.436-.103-3.192c-.099-.733-.28-1.122-.556-1.399c-.244-.243-.572-.41-1.138-.514c-.446-.082-1-.119-1.718-.134A2.25 2.25 0 0 1 14.5 6.75h-5a2.25 2.25 0 0 1-2.235-1.99M9.5 2.75a.75.75 0 0 0-.75.75v1c0 .414.336.75.75.75h5a.75.75 0 0 0 .75-.75v-1a.75.75 0 0 0-.75-.75zm6.048 7.738a.75.75 0 0 1-.036 1.06l-4.286 4a.75.75 0 0 1-1.024 0l-1.714-1.6a.75.75 0 1 1 1.024-1.096l1.202 1.122l3.774-3.522a.75.75 0 0 1 1.06.036" clip-rule="evenodd"/></svg>
      <span id="approval-count" class="tab-count" hidden></span>
    </button>
    <button class="tab" id="tab-settings" type="button" role="tab" aria-selected="false" aria-controls="page-settings" aria-label="Settings" title="Settings" data-tab="settings">
      <svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"><path d="M3 9.11v5.77C3 17 3 17 5 18.35l5.5 3.18c.83.48 2.18.48 3 0l5.5-3.18c2-1.35 2-1.35 2-3.46V9.11C21 7 21 7 19 5.65l-5.5-3.18c-.82-.48-2.17-.48-3 0L5 5.65C3 7 3 7 3 9.11"/><path d="M12 15a3 3 0 1 0 0-6a3 3 0 0 0 0 6"/></g></svg>
    </button>
  </nav>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>

  <section class="page active" id="page-overview" role="tabpanel" aria-labelledby="tab-overview" data-page="overview">
    <article class="card">
      <span id="server-status" class="status-pill stopped">Server stopped</span>
      <div class="workspace-row"><span>Provider:</span><strong id="tunnel-overview-status" class="workspace">Not configured</strong></div>
      <div class="workspace-row"><span>Workspace:</span><strong id="workspace" class="workspace">No workspace selected</strong></div>
      <button id="start-button" class="primary wide" type="button" data-action="start">Start MCP server</button>
      <div id="home-connection-error" class="inline-status-error" hidden></div>
      <button id="stop-button" class="secondary wide" type="button" data-action="stop" hidden>Stop server</button>
      <button id="restart-button" class="secondary wide" type="button" data-action="restart" hidden>Restart server</button>
    </article>
    <article id="turbo-mode-card" class="card turbo-card">
      <div class="turbo-row">
        <span class="turbo-copy">
          <span class="turbo-title">Turbo Mode</span>
          <span id="turbo-mode-badge" class="badge muted" role="status" aria-live="polite">Off</span>
        </span>
        <button id="turbo-mode-button" class="secondary turbo-button" type="button" role="switch" aria-label="Turn on Turbo Mode" aria-describedby="turbo-mode-hint" aria-checked="false" data-action="toggleTurboMode" data-turbo-next="true" disabled>Turn on</button>
      </div>
      <span id="turbo-mode-hint" class="field-hint">Start the server to enable (session-only, resets on stop).</span>
    </article>
    <div id="restart-notice" class="alert" hidden>Restart server to apply changes.</div>
    <button id="approval-banner" class="approval-alert" type="button" data-tab-target="approvals" hidden>
      <span class="approval-alert-copy">
        <strong id="approval-banner-title">Approval needed</strong>
        <span id="approval-banner-detail"></span>
      </span>
      <span class="approval-alert-action">Review</span>
    </button>
    <article class="card remote-card">
      <div class="card-head"><span class="card-label">Remote MCP endpoint</span><button id="open-public-button" class="text-button" type="button" data-action="openPublic" hidden>Open</button></div>
      <div id="public-endpoint" class="endpoint muted">Not set up yet</div>
      <button id="copy-public-button" class="primary wide" type="button" data-action="copyPublic" hidden>Copy remote URL</button>
      <button id="configure-connection" class="primary wide" type="button" data-tab-target="connections" hidden>Set up remote access</button>
      <span id="remote-hint" class="field-hint"></span>
    </article>
    <article class="card">
      <div class="card-head"><span class="card-label">Local endpoint</span><button id="copy-local-button" class="text-button" type="button" data-action="copyLocal" disabled>Copy</button></div>
      <div id="local-endpoint" class="endpoint muted">Start the server to get a local URL.</div>
    </article>
    <div class="card rows">
      <button class="row" type="button" data-tab-target="settings"><span>File access</span><strong id="access-mode">Loading</strong></button>
      <button class="row" type="button" data-tab-target="settings"><span>Command execution</span><strong id="execution-mode">Loading</strong></button>
    </div>
  </section>

  <section class="page" id="page-connections" role="tabpanel" aria-labelledby="tab-connections" data-page="connections" hidden>
    <div class="page-head">
      <h2 class="page-title">Connection</h2>
      <span id="tunnel-state" class="badge muted">Not configured</span>
    </div>

    <div class="segmented" role="radiogroup" aria-label="Tunnel provider">
      <button class="segment active" type="button" role="radio" aria-checked="true" data-provider-choice="external">
        <svg class="provider-icon" viewBox="0 0 24 24" aria-hidden="true"><g fill="none"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M2.69 6a3.33 3.33 0 1 1 6.66 0a3.33 3.33 0 0 1-6.66 0m11.97 0a3.33 3.33 0 1 1 6.65 0a3.33 3.33 0 0 1-6.65 0M2.69 18a3.33 3.33 0 1 1 6.66 0a3.33 3.33 0 0 1-6.66 0m11.96 0a3.33 3.33 0 1 1 6.67 0a3.33 3.33 0 0 1-6.67 0"/><path fill="currentColor" d="M2.69 6a3.3 3.3 0 0 0 3.33 3.33A3.33 3.33 0 1 0 2.69 6m11.97 0a3.3 3.3 0 0 0 3.33 3.32a3.33 3.33 0 1 0-3.33-3.33M2.69 18a3.3 3.3 0 0 0 3.33 3.33A3.33 3.33 0 1 0 2.69 18m11.96 0a3.3 3.3 0 0 0 3.33 3.34A3.33 3.33 0 1 0 14.65 18" opacity=".2"/><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="m8.47 15.53l7.05-7.06"/></g></svg>
        <span>Manual</span>
        <span class="provider-radio" aria-hidden="true"></span>
      </button>
      <button class="segment" type="button" role="radio" aria-checked="false" data-provider-choice="ngrok">
        <svg class="provider-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.951 7.598v6.713h1.463v-1.69l1.61 1.69H24v-.08l-2.123-2.153l2.002-1.846v-.07H21.95l-1.537 1.496v-4.06zm-2.93 2.41a2.63 2.63 0 0 0-1.787.635a2.05 2.05 0 0 0-.703 1.556c-.002.75.311 1.287.7 1.643c.526.478 1.221.626 1.767.623c.666 0 1.34-.195 1.805-.62c.521-.483.713-1.029.713-1.607c0-.73-.31-1.247-.71-1.603c-.553-.475-1.202-.628-1.785-.627m-9.062.039c-1.188-.005-2.1.977-2.104 2.25c-.004 1.296.908 2.108 2.032 2.096c.664.002.983-.244 1.308-.541v1.193h-1.37l-1.03 1.158v.2H9.66v-6.24H8.195v.435c-.381-.408-.772-.542-1.236-.551m-4.805.11l-.691.786v-.771H0v4.15h1.463v-2.799c.547.002 1.023-.002 1.49-.003v2.802h1.465v-2.595c-.004-.547-.1-.819-.307-1.061a1.43 1.43 0 0 0-.914-.51zm8.114.005v4.15h1.468l.002-2.779h1.065l1.164-1.314v-.057h-1.598l-.635.715v-.715zm-2.946 1.115c.504 0 .96.444.948.948a.956.956 0 0 1-.948.945c-.523 0-.931-.403-.947-.945c-.002-.52.443-.94.947-.948m8.703.001c.525 0 .94.434.944.95c-.027.544-.42.95-.944.95s-.934-.417-.95-.95a.955.955 0 0 1 .95-.95"/></svg>
        <span>ngrok</span>
        <span class="provider-radio" aria-hidden="true"></span>
      </button>
      <button class="segment" type="button" role="radio" aria-checked="false" data-provider-choice="cloudflare">
        <svg class="provider-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.509 16.845c.147-.507.09-.971-.155-1.316c-.225-.316-.605-.499-1.062-.52l-8.66-.113a.16.16 0 0 1-.133-.07a.2.2 0 0 1-.02-.156a.24.24 0 0 1 .203-.156l8.736-.113c1.035-.049 2.16-.886 2.554-1.913l.499-1.302a.27.27 0 0 0 .014-.168a5.689 5.689 0 0 0-10.937-.584a2.58 2.58 0 0 0-1.794-.498a2.56 2.56 0 0 0-2.223 3.18A3.634 3.634 0 0 0 0 16.751q.002.264.035.527a.174.174 0 0 0 .17.148h15.98a.22.22 0 0 0 .204-.155zm2.757-5.564c-.077 0-.161 0-.239.011c-.056 0-.105.042-.127.098l-.337 1.174c-.148.507-.092.971.154 1.317c.225.316.605.498 1.062.52l1.844.113c.056 0 .105.026.133.07a.2.2 0 0 1 .021.156a.24.24 0 0 1-.204.156l-1.92.112c-1.042.049-2.159.887-2.553 1.914l-.141.358c-.028.072.021.142.099.142h6.597a.174.174 0 0 0 .17-.126a5 5 0 0 0 .175-1.28a4.74 4.74 0 0 0-4.734-4.727"/></svg>
        <span>Cloudflare</span>
        <span class="provider-radio" aria-hidden="true"></span>
      </button>
    </div>
    <select id="tunnel-provider" class="sr-only" aria-hidden="true" tabindex="-1">
      <option value="external">Manual</option>
      <option value="ngrok">ngrok</option>
      <option value="cloudflare">Cloudflare</option>
    </select>

    <article class="card status-card">
      <div id="tunnel-status-meta" class="status-meta">
        <div class="status-row-inline">
          <div id="tunnel-cli-status" class="status-line">Checking provider CLI�</div>
          <button id="tunnel-install-guide" class="text-button inline-link" type="button" data-action="openTunnelInstallGuide" hidden>Install guide</button>
        </div>
      </div>
      <div class="actions">
        <button id="check-tunnel-configuration" class="secondary" type="button" data-action="checkTunnelConfiguration">Check setup</button>
      </div>
      <div id="tunnel-controls" class="actions" hidden>
        <button id="start-tunnel-button" class="primary" type="button" data-action="startTunnel">Start MCP server</button>
        <button id="stop-tunnel-button" class="danger" type="button" data-action="stopTunnel" hidden>Stop MCP server</button>
        <button id="restart-tunnel-button" class="secondary" type="button" data-action="restartTunnel" hidden>Restart tunnel</button>
      </div>
      <div id="tunnel-error" class="inline-warning" hidden></div>
    </article>

    <article id="ngrok-credential-card" class="card credential-card" hidden>
      <div class="card-head">
        <span class="card-label">ngrok Authtoken</span>
        <span id="ngrok-credential-badge" class="badge muted">Not saved</span>
      </div>
      <div class="actions">
        <button class="primary" type="button" data-action="saveNgrokCredential">Configure</button>
        <button class="danger" type="button" data-action="removeNgrokCredential">Remove</button>
      </div>
    </article>

    <form id="connection-form" class="card form-card">
      <div id="external-url-field" class="field">
        <label for="connection-public-url">Public HTTPS URL</label>
        <input id="connection-public-url" class="connection-value" type="text" inputmode="url" placeholder="mcp.example.com or https://mcp.example.com" spellcheck="false" autocomplete="url" aria-describedby="public-url-hint">
        <span id="public-url-hint" class="field-hint">HTTPS is added automatically when you enter a hostname. Do not enter a path.</span>
      </div>

      <div id="ngrok-fields" hidden>
        <div class="field">
          <span class="field-label" id="ngrok-domain-mode-label">Domain mode</span>
          <div class="segmented segmented-two" role="radiogroup" aria-labelledby="ngrok-domain-mode-label">
            <button class="segment active" type="button" role="radio" aria-checked="true" data-domain-mode-choice="random">
              <svg class="provider-icon" viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M24 21V9h-2v14h8v-2zm-4-6v-4c0-1.103-.897-2-2-2h-6v14h2v-6h1.48l2.335 6h2.145l-2.333-6H18c1.103 0 2-.897 2-2m-6-4h4v4h-4zM8 23H4c-1.103 0-2-.897-2-2V9h2v12h4V9h2v12c0 1.103-.897 2-2 2"/></svg>
              <span>Default</span>
              <span class="provider-radio" aria-hidden="true"></span>
            </button>
            <button class="segment" type="button" role="radio" aria-checked="false" data-domain-mode-choice="reserved">
              <svg class="provider-icon" viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M30 11h-5v10h2v-3h3a2.003 2.003 0 0 0 2-2v-3a2 2 0 0 0-2-2m-3 5v-3h3l.001 3Zm-17-3h2v8h2v-8h2v-2h-6zm13-2h-6v2h2v8h2v-8h2zM6 11v4H3v-4H1v10h2v-4h3v4h2V11z"/></svg>
              <span>Managed</span>
              <span class="provider-radio" aria-hidden="true"></span>
            </button>
          </div>
          <select id="ngrok-domain-mode" class="sr-only" aria-hidden="true" tabindex="-1">
            <option value="random">Default</option>
            <option value="reserved">Managed</option>
          </select>
        </div>
        <div id="ngrok-reserved-domain-field" class="field" hidden>
          <label for="ngrok-domain">Managed Domain</label>
          <input id="ngrok-domain" class="connection-value" type="text" inputmode="url" spellcheck="false" placeholder="your-domain.ngrok.app">
        </div>
      </div>

      <div id="cloudflare-fields" hidden>
        <span class="field-hint">Quick Tunnel creates a temporary URL on each start. Use Manual for a fixed domain.</span>
        <details class="inline-advanced">
          <summary><span><strong>Advanced</strong><small>Executable path</small></span></summary>
          <div class="field">
            <label for="cloudflare-executable">cloudflared executable</label>
            <input id="cloudflare-executable" class="connection-value" type="text" spellcheck="false" placeholder="PATH">
          </div>
        </details>
      </div>

      <div class="field port-field">
        <label for="connection-port">Local port</label>
        <input id="connection-port" class="connection-value" type="number" min="1" max="65535" step="1" required>
      </div>

      <button id="save-connection-button" class="primary save-button" type="submit">Save connection</button>
    </form>

    <div id="connection-restart-notice" class="inline-warning" hidden>Restart server to apply changes.</div>
    <article class="card compact-card">
      <div class="card-head"><span class="card-label">Local target</span><button class="text-button" type="button" data-action="copyTarget">Copy</button></div>
      <div id="tunnel-target" class="endpoint">http://127.0.0.1:3000</div>
    </article>
  </section>

  <section class="page" id="page-approvals" role="tabpanel" aria-labelledby="tab-approvals" data-page="approvals" hidden>
    <h2 class="page-title">Approvals</h2>
    <div id="approvals-list"></div>
  </section>

  <section class="page" id="page-settings" role="tabpanel" aria-labelledby="tab-settings" data-page="settings" hidden>
    <h2 class="page-title">Server settings</h2>
    <form id="settings-form">
      <article class="card settings-card">
        <div class="card-label">ACCESS POLICY</div>
        <label class="toggle-row">
          <span class="toggle-copy"><strong>Read-only mode</strong><small>Block file changes and execution.</small></span>
          <input id="setting-read-only" type="checkbox">
        </label>
        <label class="toggle-row">
          <span class="toggle-copy"><strong>Command execution</strong><small>Allow approved local commands.</small></span>
          <input id="setting-enable-exec" type="checkbox">
        </label>
        <label class="toggle-row last">
          <span class="toggle-copy"><strong>Read-scope mutations</strong><small>Expose write tools to read-scope clients.</small></span>
          <input id="setting-read-scope-mutations" type="checkbox">
        </label>
      </article>
      <article class="card settings-card">
        <div class="card-label">LOG LEVEL</div>
        <div class="field">
          <div class="segmented log-level-segmented" role="radiogroup" aria-label="Log Level">
            <button class="segment" type="button" role="radio" aria-checked="false" data-log-level-choice="minimal">Minimal</button>
            <button class="segment" type="button" role="radio" aria-checked="true" data-log-level-choice="normal">Normal</button>
            <button class="segment" type="button" role="radio" aria-checked="false" data-log-level-choice="verbose">Verbose</button>
          </div>
        </div>
      </article>
      <details class="card advanced-card">
        <summary><span><strong>Command policy</strong><small>Timeout and Configurations</small></span></summary>
        <div class="field">
          <label for="setting-timeout">Command timeout</label>
          <div class="input-suffix"><input id="setting-timeout" type="number" min="1000" max="120000" step="1000" required><span>ms</span></div>
        </div>
        <div class="field"><label for="setting-allowlist">Allowed commands</label><input id="setting-allowlist" type="text" spellcheck="false" placeholder="node, npm, git"></div>
        <div class="field"><label for="setting-denylist">Denied commands</label><input id="setting-denylist" type="text" spellcheck="false"></div>
      </details>
      <button class="primary save-button" type="submit">Save settings</button>
    </form>
    <p class="page-footnote warning-footnote">Commands run with your OS account permissions. This is not a sandbox.</p>
  </section>

  <script defer src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function isTunnelSettings(value: unknown): value is TunnelSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  if (!['external', 'ngrok', 'cloudflare'].includes(String(settings['provider']))) return false;
  const ngrok = settings['ngrok'];
  const cloudflare = settings['cloudflare'];
  if (!ngrok || typeof ngrok !== 'object' || !cloudflare || typeof cloudflare !== 'object') return false;
  const ngrokSettings = ngrok as Record<string, unknown>;
  const cloudflareSettings = cloudflare as Record<string, unknown>;
  return (ngrokSettings['domainMode'] === 'random' || ngrokSettings['domainMode'] === 'reserved')
    && typeof ngrokSettings['reservedDomain'] === 'string'
    && ngrokSettings['reservedDomain'].length <= 1024
    && typeof cloudflareSettings['executablePath'] === 'string'
    && cloudflareSettings['executablePath'].length <= 1024;
}

function isSidebarSettings(value: unknown): value is SidebarSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  return ['minimal', 'normal', 'verbose'].includes(String(settings['logLevel']))
    && Number.isInteger(settings['port'])
    && typeof settings['publicUrl'] === 'string'
    && typeof settings['readOnly'] === 'boolean'
    && typeof settings['enableExec'] === 'boolean'
    && typeof settings['allowMutationsWithReadScope'] === 'boolean'
    && Number.isInteger(settings['commandTimeoutMs'])
    && typeof settings['allowedCommands'] === 'string'
    && typeof settings['deniedCommands'] === 'string';
}

export function getSidebarViewId(): string {
  return VIEW_ID;
}
