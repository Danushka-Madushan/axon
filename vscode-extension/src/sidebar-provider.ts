import * as vscode from 'vscode';
import type { PendingApprovalSnapshot } from './approval-provider.js';
import type { TunnelSettings } from './tunnel/settings.js';
import type { TunnelSnapshot } from './tunnel/types.js';

export interface SidebarSettings {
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
  };
  readonly settings: SidebarSettings;
  readonly tunnel: {
    readonly settings: TunnelSettings;
    readonly snapshot: TunnelSnapshot;
    readonly cli: { readonly installed: boolean | null; readonly executablePath: string | null; readonly version: string | null; readonly error: string | null; readonly installGuideUrl: string | null };
    readonly credentials: { readonly ngrok: boolean; readonly cloudflareApi: boolean; readonly cloudflareTunnel: boolean };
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
  requestTunnelCredential(provider: 'ngrok' | 'cloudflare'): Promise<boolean>;
  removeTunnelCredential(provider: 'ngrok' | 'cloudflare'): Promise<void>;
  checkTunnelCli(): Promise<void>;
  checkTunnelConfiguration(): Promise<void>;
  resolveApproval(id: string, approved: boolean): boolean;
}

interface WebviewMessage {
  readonly type?: unknown;
  readonly action?: unknown;
  readonly id?: unknown;
  readonly approved?: unknown;
  readonly settings?: unknown;
  readonly tunnelSettings?: unknown;
  readonly provider?: unknown;
}

const VIEW_ID = 'mcp-io.sidebar';

export class McpIoSidebarProvider implements vscode.WebviewViewProvider {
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
    void vscode.commands.executeCommand('workbench.view.extension.mcp-io');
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
          else if (message.action === 'removeCloudflareCredential') {
            await this.actions.removeTunnelCredential('cloudflare');
            this.sendNotice('Cloudflare API credential removed.');
          }
          break;
        case 'approval':
          if (typeof message.id === 'string' && message.id.length <= 64 && typeof message.approved === 'boolean') {
            if (!this.actions.resolveApproval(message.id, message.approved)) {
              this.sendError('This approval has already expired or was resolved.');
            }
          }
          break;
        case 'saveTunnelSettings':
          if (!isTunnelSettings(message.tunnelSettings)) {
            this.sendError('Tunnel settings were invalid. Review the provider fields and try again.');
            return;
          }
          await this.actions.saveTunnelSettings(message.tunnelSettings);
          this.sendNotice('Tunnel settings saved. Restart MCP-IO to apply provider changes.');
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
            const restart = serverRunning ? ' Restart MCP-IO to apply changes.' : '';
            this.sendNotice(`Connection saved.${restart}`);
          }
          break;
        case 'requestTunnelCredential':
          if (message.provider !== 'ngrok' && message.provider !== 'cloudflare') {
            this.sendError('Select a supported tunnel provider first.');
            return;
          }
          if (await this.actions.requestTunnelCredential(message.provider)) {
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
            const restart = serverRunning ? ' Restart the server to apply changes.' : '';
            this.sendNotice(`${connectionChanged ? 'Connection saved.' : 'Settings saved.'}${restart}`);
          }
          break;
        default:
          return;
      }
      await this.refresh();
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The requested action could not be completed.';
      if (/invalid url|public_url is required/i.test(detail)) {
        this.sendError('A public HTTPS URL is missing or invalid. Configure your tunnel URL to start MCP-IO.', 'configureConnection');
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
    if (!url) throw new Error('No installation guide is available for External / Manual mode.');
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
  <title>MCP-IO</title>
</head>
<body>
  <nav class="tabs" role="tablist" aria-label="MCP-IO navigation">
    <button class="tab active" id="tab-overview" type="button" role="tab" aria-selected="true" aria-controls="page-overview" data-tab="overview">Home</button>
    <button class="tab" id="tab-connections" type="button" role="tab" aria-selected="false" aria-controls="page-connections" data-tab="connections">Connection</button>
    <button class="tab" id="tab-approvals" type="button" role="tab" aria-selected="false" aria-controls="page-approvals" data-tab="approvals">Approvals<span id="approval-count" class="tab-count" hidden></span></button>
    <button class="tab" id="tab-settings" type="button" role="tab" aria-selected="false" aria-controls="page-settings" data-tab="settings">Settings</button>
  </nav>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>

  <section class="page active" id="page-overview" role="tabpanel" aria-labelledby="tab-overview" data-page="overview">
    <article class="card">
      <span id="server-status" class="status-pill stopped">Server stopped</span>
      <div class="workspace-row"><span>Tunnel:</span><strong id="tunnel-overview-status" class="workspace">Not configured</strong></div>
      <div class="workspace-row"><span>Workspace:</span><strong id="workspace" class="workspace">No workspace selected</strong></div>
      <button id="start-button" class="primary wide" type="button" data-action="start">Start server</button>
      <button id="stop-button" class="secondary wide" type="button" data-action="stop" hidden>Stop server</button>
      <button id="restart-button" class="secondary wide" type="button" data-action="restart" hidden>Restart server</button>
    </article>
    <div id="restart-notice" class="alert" hidden>Restart the server to apply your saved changes.</div>
    <button id="approval-banner" class="alert" type="button" data-tab-target="approvals" hidden></button>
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
      <button class="segment active" type="button" role="radio" aria-checked="true" data-provider-choice="external">Manual</button>
      <button class="segment" type="button" role="radio" aria-checked="false" data-provider-choice="ngrok">ngrok</button>
      <button class="segment" type="button" role="radio" aria-checked="false" data-provider-choice="cloudflare">cloudflared</button>
    </div>
    <select id="tunnel-provider" class="sr-only" aria-hidden="true" tabindex="-1">
      <option value="external">External / Manual</option>
      <option value="ngrok">ngrok</option>
      <option value="cloudflare">Cloudflare Tunnel</option>
    </select>

    <article class="card status-card">
      <div class="status-meta">
        <div id="tunnel-cli-status" class="status-line">Checking provider CLI…</div>
        <div id="tunnel-last-connected" class="field-hint" hidden></div>
        <button id="tunnel-install-guide" class="text-button inline-link" type="button" data-action="openTunnelInstallGuide" hidden>Install guide</button>
      </div>
      <div class="actions">
        <button id="check-tunnel-cli" class="secondary" type="button" data-action="checkTunnelCli">Check CLI</button>
        <button id="check-tunnel-configuration" class="secondary" type="button" data-action="checkTunnelConfiguration">Check setup</button>
      </div>
      <div id="tunnel-controls" class="actions" hidden>
        <button id="start-tunnel-button" class="primary" type="button" data-action="startTunnel">Start server + tunnel</button>
        <button id="stop-tunnel-button" class="danger" type="button" data-action="stopTunnel" hidden>Stop tunnel</button>
        <button id="restart-tunnel-button" class="secondary" type="button" data-action="restartTunnel" hidden>Restart tunnel</button>
      </div>
      <div id="tunnel-error" class="inline-warning" hidden></div>
    </article>

    <article id="ngrok-credential-card" class="card credential-card" hidden>
      <div class="card-head">
        <span class="card-label">ngrok Authtoken</span>
        <span id="ngrok-credential-badge" class="badge muted">Not saved</span>
      </div>
      <span id="ngrok-credential-status" class="field-hint">No Authtoken saved.</span>
      <div class="actions">
        <button class="primary" type="button" data-action="saveNgrokCredential">Save / Replace</button>
        <button class="danger" type="button" data-action="removeNgrokCredential">Remove</button>
      </div>
    </article>

    <article id="cloudflare-credential-card" class="card credential-card" hidden>
      <div class="card-head">
        <span class="card-label">Cloudflare API token</span>
        <span id="cloudflare-credential-badge" class="badge muted">Not saved</span>
      </div>
      <span id="cloudflare-credential-status" class="field-hint">No API token saved.</span>
      <span id="cloudflare-connector-status" class="field-hint">Connector token is created automatically during provisioning.</span>
      <span class="field-hint">Requires Tunnel Write, DNS Read, and DNS Write (scoped to the zone).</span>
      <div class="actions">
        <button class="primary" type="button" data-action="saveCloudflareCredential">Save / Replace</button>
        <button class="danger" type="button" data-action="removeCloudflareCredential">Remove</button>
      </div>
    </article>

    <form id="connection-form" class="card form-card">
      <div id="external-url-field" class="field">
        <label for="connection-public-url">Public HTTPS URL</label>
        <input id="connection-public-url" class="connection-value" type="url" inputmode="url" placeholder="https://mcp.example.com" spellcheck="false" autocomplete="url">
        <span class="field-hint">Origin only, without a path (for example, <code>https://mcp.example.com</code>).</span>
      </div>

      <div id="ngrok-fields" hidden>
        <div class="field">
          <label for="ngrok-domain">Reserved domain <span class="optional-tag">optional</span></label>
          <input id="ngrok-domain" class="connection-value" type="url" inputmode="url" spellcheck="false" placeholder="https://your-domain.ngrok.app">
          <span class="field-hint">Leave blank to use your ngrok account's Dev Domain.</span>
        </div>
        <details class="inline-advanced">
          <summary><span><strong>Advanced</strong><small>Custom executable path</small></span></summary>
          <div class="field">
            <label for="ngrok-executable">ngrok executable path</label>
            <input id="ngrok-executable" class="connection-value" type="text" spellcheck="false" placeholder="Detected from PATH">
          </div>
        </details>
      </div>

      <div id="cloudflare-fields" hidden>
        <div class="field">
          <label for="cloudflare-hostname">Public hostname</label>
          <input id="cloudflare-hostname" class="connection-value" type="text" spellcheck="false" placeholder="mcp.example.com">
        </div>
        <div class="field-grid">
          <div class="field">
            <label for="cloudflare-account">Account ID</label>
            <input id="cloudflare-account" class="connection-value" type="text" spellcheck="false" autocomplete="off" placeholder="Cloudflare Account ID">
          </div>
          <div class="field">
            <label for="cloudflare-zone">Zone ID</label>
            <input id="cloudflare-zone" class="connection-value" type="text" spellcheck="false" autocomplete="off" placeholder="Cloudflare Zone ID">
          </div>
        </div>
        <div class="field">
          <label for="cloudflare-tunnel-name">Dedicated tunnel name</label>
          <input id="cloudflare-tunnel-name" class="connection-value" type="text" spellcheck="false" value="mcp-io" placeholder="mcp-io">
          <span id="cloudflare-tunnel-id" class="field-hint">Tunnel ID will be created during provisioning.</span>
        </div>
        <details class="inline-advanced">
          <summary><span><strong>Advanced</strong><small>Custom executable path</small></span></summary>
          <div class="field">
            <label for="cloudflare-executable">cloudflared executable path</label>
            <input id="cloudflare-executable" class="connection-value" type="text" spellcheck="false" placeholder="Detected from PATH">
          </div>
        </details>
        <span class="field-hint">MCP-IO creates a remotely-managed tunnel and keeps it when you stop the server.</span>
      </div>

      <div class="field port-field">
        <label for="connection-port">Local port</label>
        <input id="connection-port" class="connection-value" type="number" min="1" max="65535" step="1" required>
      </div>

      <button id="save-connection-button" class="primary save-button" type="submit">Save connection</button>
    </form>

    <div id="connection-restart-notice" class="inline-warning" hidden>Restart MCP-IO to apply saved provider changes.</div>
    <article class="card compact-card">
      <div class="card-head"><span class="card-label">Local tunnel target</span><button class="text-button" type="button" data-action="copyTarget">Copy</button></div>
      <div id="tunnel-target" class="endpoint">http://127.0.0.1:3000</div>
      <span class="field-hint">Traffic forwards to this loopback address.</span>
    </article>
    <p class="page-footnote">Changing providers or hostnames updates the OAuth issuer. Restart MCP-IO and reconnect your client afterward.</p>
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
  const ngrokValues = ['executablePath', 'reservedDomain'];
  const cloudflareValues = ['executablePath', 'accountId', 'zoneId', 'hostname', 'tunnelName', 'tunnelId', 'dnsRecordId'];
  return ngrokValues.every((key) => typeof ngrokSettings[key] === 'string' && ngrokSettings[key].length <= 1024)
    && cloudflareValues.every((key) => typeof cloudflareSettings[key] === 'string' && cloudflareSettings[key].length <= 1024);
}

function isSidebarSettings(value: unknown): value is SidebarSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  return Number.isInteger(settings['port'])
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
