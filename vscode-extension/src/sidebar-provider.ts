import * as vscode from 'vscode';
import type { PendingApprovalSnapshot } from './approval-provider.js';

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
  readonly approvals: readonly PendingApprovalSnapshot[];
}

export interface SidebarActions {
  getState(): SidebarState;
  start(): Promise<void>;
  stop(): Promise<void>;
  saveSettings(settings: SidebarSettings): Promise<void>;
  resolveApproval(id: string, approved: boolean): boolean;
}

interface WebviewMessage {
  readonly type?: unknown;
  readonly action?: unknown;
  readonly id?: unknown;
  readonly approved?: unknown;
  readonly settings?: unknown;
}

const VIEW_ID = 'localbridge.sidebar';

export class LocalBridgeSidebarProvider implements vscode.WebviewViewProvider {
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
    void vscode.commands.executeCommand('workbench.view.extension.localbridge');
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
          else if (message.action === 'copyLocal') await this.copyEndpoint('localEndpoint');
          else if (message.action === 'copyPublic') await this.copyEndpoint('publicEndpoint');
          else if (message.action === 'openPublic') await this.openPublicEndpoint();
          else if (message.action === 'openSettings') {
            await vscode.commands.executeCommand(
              'workbench.action.openSettings',
              '@ext:localbridge.localbridge-vscode',
            );
          }
          break;
        case 'approval':
          if (typeof message.id === 'string' && message.id.length <= 64 && typeof message.approved === 'boolean') {
            if (!this.actions.resolveApproval(message.id, message.approved)) {
              this.sendError('This approval has already expired or was resolved.');
            }
          }
          break;
        case 'saveSettings':
          if (!isSidebarSettings(message.settings)) {
            this.sendError('The settings were invalid. Review the values and try again.');
            return;
          }
          await this.actions.saveSettings(message.settings);
          this.sendNotice('Settings saved. Restart LocalBridge to apply changes to a running server.');
          break;
        default:
          return;
      }
      await this.refresh();
    } catch (error) {
      this.sendError(error instanceof Error ? error.message : 'The requested action could not be completed.');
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

  private async openPublicEndpoint(): Promise<void> {
    const endpoint = this.actions.getState().server.publicEndpoint;
    if (!endpoint) throw new Error('Configure a public HTTPS URL first.');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Only a valid public HTTPS endpoint can be opened.');
    }
    await vscode.env.openExternal(vscode.Uri.parse(url.toString()));
  }

  private sendError(message: string): void {
    void this.view?.webview.postMessage({ type: 'error', message });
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
  <title>LocalBridge</title>
</head>
<body>
  <header class="brand"><h1>LocalBridge</h1><span class="muted tiny">MCP CONTROL CENTER</span></header>
  <nav class="tabs" aria-label="LocalBridge sections">
    <button class="tab active" data-tab="overview">Overview</button>
    <button class="tab" data-tab="connections">Connections</button>
    <button class="tab" data-tab="approvals">Approvals <span id="approval-count"></span></button>
    <button class="tab" data-tab="settings">Settings</button>
  </nav>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>

  <section class="page active" data-page="overview">
    <div class="card">
      <div class="card-head"><strong>MCP SERVER</strong><span id="server-status" class="status">Stopped</span></div>
      <div id="workspace" class="workspace tiny muted">No workspace selected</div>
      <div class="actions">
        <button id="start-button" data-action="start">Start server</button>
        <button id="stop-button" class="secondary" data-action="stop" disabled>Stop server</button>
      </div>
      <div id="restart-notice" class="warning" hidden>Settings have changed. Restart LocalBridge to apply them.</div>
    </div>
    <div class="card">
      <div class="card-head"><strong>LOCAL MCP ENDPOINT</strong></div>
      <div id="local-endpoint" class="endpoint muted">Not running</div>
      <div class="actions"><button class="secondary" data-action="copyLocal">Copy local endpoint</button></div>
    </div>
    <div class="card">
      <div class="card-head"><strong>QUICK STATUS</strong></div>
      <div id="quick-settings" class="tiny muted">Loading configuration…</div>
    </div>
  </section>

  <section class="page" data-page="connections">
    <div class="section-title">Public connection</div>
    <div class="card">
      <div class="field"><label for="connection-public-url">Configured public HTTPS origin</label><div id="connection-public-url" class="endpoint muted">Not configured</div></div>
      <div class="field"><label for="public-endpoint">MCP endpoint</label><div id="public-endpoint" class="endpoint muted">Not configured</div></div>
      <div class="actions">
        <button data-action="copyPublic">Copy MCP endpoint</button>
        <button class="secondary" data-action="openPublic">Open URL</button>
      </div>
    </div>
    <div class="section-title">Tunnel forwarding</div>
    <div class="card">
      <p class="tiny">Your Cloudflare Tunnel or ngrok process must forward its HTTPS origin to the local endpoint below. LocalBridge does not start or manage the tunnel.</p>
      <div id="tunnel-target" class="endpoint">http://127.0.0.1:3000</div>
      <div class="actions"><button class="secondary" data-action="copyLocal">Copy local target</button><button class="secondary" data-action="openSettings">Open VS Code settings</button></div>
    </div>
    <div class="footer">Keep the public URL stable. OAuth tokens are bound to the configured resource URL; changing tunnel domains may require reconnecting the client.</div>
  </section>

  <section class="page" data-page="approvals">
    <div class="section-title">Waiting for your decision</div>
    <div id="approvals-list"></div>
    <div class="footer">Each approval applies to one exact operation. Requests expire automatically and are denied when LocalBridge stops.</div>
  </section>

  <section class="page" data-page="settings">
    <div class="section-title">Server configuration</div>
    <form id="settings-form">
      <div class="field"><label for="setting-port">Local HTTP port</label><input id="setting-port" type="number" min="1" max="65535" step="1" required></div>
      <div class="field"><label for="setting-public-url">Stable public HTTPS origin</label><input id="setting-public-url" type="text" placeholder="https://bridge.example.com" spellcheck="false"></div>
      <div class="toggle"><span>Read-only mode</span><input id="setting-read-only" type="checkbox"></div>
      <div class="toggle"><span>Enable command execution</span><input id="setting-enable-exec" type="checkbox"></div>
      <div class="toggle"><span>Allow mutations for read-scope clients</span><input id="setting-read-scope-mutations" type="checkbox"></div>
      <div class="field"><label for="setting-timeout">Command timeout (ms)</label><input id="setting-timeout" type="number" min="1000" max="120000" step="1000" required></div>
      <div class="field"><label for="setting-allowlist">Allowed commands (comma separated)</label><input id="setting-allowlist" type="text" spellcheck="false"></div>
      <div class="field"><label for="setting-denylist">Denied commands (comma separated)</label><input id="setting-denylist" type="text" spellcheck="false"></div>
      <div class="actions"><button type="submit">Save settings</button><button class="secondary" type="button" data-action="openSettings">Open VS Code settings</button></div>
    </form>
    <div class="warning">Command execution runs with your Windows/macOS/Linux user privileges. It is not an operating-system sandbox. Keep it disabled unless you need it.</div>
    <div class="footer">Changes are saved to VS Code User settings. A running server keeps its startup configuration until it is restarted.</div>
  </section>
  <footer class="footer">LocalBridge runs locally. Remote clients cannot approve their own requests.</footer>

  <script defer src="${scriptUri}"></script>
</body>
</html>`;
  }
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