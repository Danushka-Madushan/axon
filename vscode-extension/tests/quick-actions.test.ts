import assert from 'node:assert/strict';
import test from 'node:test';
import type { SidebarState } from '../src/sidebar-provider.js';
import { buildGeminiCliConfig, buildQuickActionItems, getUsableEndpoint, selectMcpEndpoint } from '../src/commands/quick-actions-model.js';

function state(overrides: Partial<SidebarState['server']> = {}, tunnelOverrides: Partial<SidebarState['tunnel']['snapshot']> = {}): SidebarState {
  return {
    server: {
      status: 'running', workspace: 'C:/workspace', port: 3000,
      localEndpoint: 'http://127.0.0.1:3000/mcp',
      publicEndpoint: 'https://mcp.example.com/mcp',
      restartRequired: false, turboMode: false, ...overrides,
    },
    settings: {
      port: 3000, publicUrl: 'https://mcp.example.com', readOnly: false,
      enableExec: false, allowMutationsWithReadScope: false, commandTimeoutMs: 30_000,
      allowedCommands: 'node', deniedCommands: 'powershell',
    },
    tunnel: {
      settings: { provider: 'ngrok', ngrok: { domainMode: 'assigned', reservedDomain: '' }, cloudflare: { executablePath: '' } },
      snapshot: {
        provider: 'ngrok', state: 'connected', publicOrigin: 'https://mcp.example.com',
        localOrigin: 'http://127.0.0.1:3000', managed: true, lastError: null, lastConnectedAt: Date.now(),
        ...tunnelOverrides,
      },
      cli: { installed: null, executablePath: null, version: null, error: null, installGuideUrl: null },
      credentials: { ngrok: true },
    },
    approvals: [],
  };
}

test('standard endpoint prefers a connected public tunnel', () => {
  assert.deepEqual(selectMcpEndpoint(state()), { endpoint: 'https://mcp.example.com/mcp', target: 'public' });
});

test('starting server does not offer lifecycle actions that cannot safely complete yet', () => {
  const starting = state({ status: 'starting', localEndpoint: null, publicEndpoint: null });
  const labels = buildQuickActionItems(starting).map((item) => item.label);
  assert.equal(labels.some((label) => label.includes('Start MCP-IO')), false);
  assert.equal(labels.some((label) => label.includes('Restart MCP-IO')), false);
  assert.equal(labels.some((label) => label.includes('Stop MCP-IO')), false);
});

test('standard endpoint falls back to local when managed tunnel is not connected', () => {
  assert.deepEqual(selectMcpEndpoint(state({}, { state: 'failed', publicOrigin: null })), {
    endpoint: 'http://127.0.0.1:3000/mcp', target: 'local',
  });
});

test('stopped server can copy its configured local endpoint without claiming it is active', () => {
  const stopped = state({ status: 'stopped', localEndpoint: null, publicEndpoint: null });
  assert.deepEqual(selectMcpEndpoint(stopped), { endpoint: 'http://127.0.0.1:3000/mcp', target: 'local' });
  assert.equal(buildQuickActionItems(stopped)[0]?.label.includes('Stopped'), true);
});

test('external public endpoint is selected while the local server is running', () => {
  const manual = state({}, { provider: 'external', state: 'configured', managed: false });
  assert.deepEqual(selectMcpEndpoint(manual), { endpoint: 'https://mcp.example.com/mcp', target: 'public' });
});

test('Gemini CLI snippet uses the Streamable HTTP httpUrl property and valid JSON', () => {
  assert.deepEqual(JSON.parse(buildGeminiCliConfig('https://mcp.example.com/mcp')), {
    mcpServers: { 'mcp-io': { httpUrl: 'https://mcp.example.com/mcp' } },
  });
});

test('endpoint validation rejects credentials, query strings, fragments and wrong paths', () => {
  assert.equal(getUsableEndpoint('https://user:pass@example.com/mcp'), null);
  assert.equal(getUsableEndpoint('https://example.com/mcp?access_token=secret'), null);
  assert.equal(getUsableEndpoint('https://example.com/mcp#fragment'), null);
  assert.equal(getUsableEndpoint('https://example.com/other'), null);
});

test('Quick Actions are state-aware and expose the unsupported token action honestly', () => {
  const items = buildQuickActionItems(state({ turboMode: true }));
  assert.equal(items.some((item) => item.label === '$(refresh) Restart MCP-IO'), true);
  assert.equal(items.some((item) => item.label.includes('Turbo Mode: ON')), true);
  assert.equal(items.find((item) => item.action === 'copy-token-endpoint')?.description.includes('not supported'), true);
});