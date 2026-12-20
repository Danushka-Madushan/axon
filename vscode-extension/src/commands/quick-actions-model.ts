import type { SidebarState } from '../sidebar-provider.js';

export interface QuickActionModelItem {
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  readonly alwaysShow?: boolean;
  readonly action?: string;
}

export function getUsableEndpoint(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/mcp' && url.pathname !== '/mcp/') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function selectMcpEndpoint(state: SidebarState): { endpoint: string; target: 'public' | 'local' } | null {
  const tunnel = state.tunnel.snapshot;
  const publicEndpoint = getUsableEndpoint(state.server.publicEndpoint);
  if (state.server.status === 'running' && publicEndpoint
    && (tunnel.provider === 'external' || tunnel.state === 'connected')) {
    return { endpoint: publicEndpoint, target: 'public' };
  }
  const localEndpoint = getUsableEndpoint(state.server.localEndpoint)
    ?? (state.server.status === 'stopped' ? `http://127.0.0.1:${state.server.port}/mcp` : null);
  return localEndpoint ? { endpoint: localEndpoint, target: 'local' } : null;
}

export function buildGeminiCliConfig(endpoint: string): string {
  const usable = getUsableEndpoint(endpoint);
  if (!usable) throw new Error('A valid MCP-IO endpoint is not available.');
  return JSON.stringify({ mcpServers: { 'mcp-io': { httpUrl: usable } } }, null, 2);
}

export function buildQuickActionItems(state: SidebarState): QuickActionModelItem[] {
  const serverStatus = state.server.status;
  const tunnel = state.tunnel.snapshot;
  const tunnelLabel = tunnel.provider === 'external'
    ? (tunnel.state === 'configured' || tunnel.state === 'connected' ? 'Manual · External endpoint (not monitored)' : 'Manual · Not configured')
    : `${tunnel.provider === 'cloudflare' ? 'Cloudflare Quick Tunnel' : 'ngrok'} · ${tunnel.state}`;
  const statusLabel = serverStatus === 'running' ? 'Running' : serverStatus === 'starting' ? 'Starting' : 'Stopped';
  const manualConfigured = tunnel.provider === 'external' && (tunnel.state === 'configured' || tunnel.state === 'connected');
  const statusMode = serverStatus === 'running'
    ? (tunnel.state === 'connected' && tunnel.provider !== 'external' ? 'Public' : manualConfigured ? 'Manual' : 'Local')
    : 'Local';
  const endpoint = serverStatus === 'running' ? selectMcpEndpoint(state)?.endpoint : null;
  const items: QuickActionModelItem[] = [{
    label: `${serverStatus === 'running' ? '$(check)' : serverStatus === 'starting' ? '$(sync~spin)' : '$(circle-slash)'} MCP-IO: ${statusLabel} · ${statusMode}`,
    description: tunnelLabel,
    detail: [endpoint ? `Endpoint: ${endpoint}` : 'No active endpoint', state.server.restartRequired ? 'Restart required to apply saved settings' : ''].filter(Boolean).join(' · '),
    alwaysShow: true,
  }];
  items.push(
    { label: '$(clippy) Copy MCP Endpoint', description: 'Copy the current public endpoint, or the local endpoint when no public tunnel is connected.', action: 'copy-endpoint' },
    { label: '$(key) Copy MCP Endpoint (with token)', description: 'Unavailable: MCP-IO currently requires OAuth Bearer authentication; URL tokens are not supported.', action: 'copy-token-endpoint' },
    { label: '$(bracket) Copy MCP Config (Gemini CLI)', description: 'Copy an httpUrl mcpServers snippet for ~/.gemini/settings.json.', action: 'copy-gemini-config' },
    { label: '$(layout-sidebar-left) Open MCP-IO', description: 'View connection status and configuration.', action: 'open-control-center' },
    {
      label: state.server.turboMode ? '$(zap) Turbo Mode: ON (Click to disable)' : '$(zap) Turbo Mode: OFF (Click to enable)',
      description: state.server.status === 'running'
        ? (state.server.turboMode ? 'Eligible operations run without VS Code approval prompts.' : 'Enable the session-only approval shortcut; existing restrictions remain enforced.')
        : 'Available only while MCP-IO is running.',
      action: 'toggle-turbo',
    },
    { label: '$(gear) Open MCP-IO Settings', description: 'Open MCP-IO configuration in VS Code Settings.', action: 'open-settings' },
  );
  if (serverStatus === 'stopped') {
    items.push({ label: '$(play) Start MCP-IO', description: 'Start the server and selected tunnel provider.', action: 'start' });
  } else if (serverStatus === 'running') {
    items.push({ label: '$(refresh) Restart MCP-IO', description: 'Restart the server and selected tunnel provider.', action: 'restart' });
    items.push({ label: '$(stop) Stop MCP-IO', description: 'Stop the server and managed tunnel.', action: 'stop' });
  }
  items.push(
    { label: '$(info) Show Server Status', description: 'Open the Control Center and show the current server state.', action: 'status' },
    { label: '$(output) Show Output', description: 'Open the MCP-IO Output channel.', action: 'output' },
  );
  return items;
}