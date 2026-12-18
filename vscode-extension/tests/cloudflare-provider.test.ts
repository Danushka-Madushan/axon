import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createManagedProcess } from '../src/tunnel/process-manager.js';
import { CloudflareTunnelProvider } from '../src/tunnel/providers/cloudflare.js';

const ACCOUNT_ID = 'a'.repeat(32);
const ZONE_ID = 'b'.repeat(32);
const TUNNEL_ID = '12345678-1234-4abc-8def-1234567890ab';
const TOKEN = 'eyJhbGciOiJ0ZXN0LW1jcC1pby10dW5uZWwtdG9rZW4';

interface MockState {
  readonly calls: { readonly url: string; readonly method: string; readonly body?: unknown }[];
  readonly dnsRecords: Array<{ id: string; name: string; type: string; content: string; proxied: boolean; comment?: string | null }>;
  ingress: Array<{ hostname?: string; service?: string }>;
  warpRouting: { enabled: boolean };
  readonly persisted: Array<{ tunnelId: string; dnsRecordId?: string }>;
  savedToken: string | undefined;
  haConnections: number;
  createDnsCount: number;
  updateDnsCount: number;
  updateConfigCount: number;
  processArgs: readonly string[];
  processEnv: NodeJS.ProcessEnv | undefined;
}

function createProvider(overrides: Partial<ConstructorParameters<typeof CloudflareTunnelProvider>[0]> = {}) {
  const state: MockState = {
    calls: [], dnsRecords: [], ingress: [], warpRouting: { enabled: true }, persisted: [], savedToken: undefined,
    haConnections: 2, createDnsCount: 0, updateDnsCount: 0, updateConfigCount: 0, processArgs: [], processEnv: undefined,
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    state.calls.push({ url, method, ...(body === undefined ? {} : { body }) });

    if (url.startsWith('http://127.0.0.1:')) {
      return new Response(`# HELP cloudflared_tunnel_ha_connections Number of active HA connections\ncloudflared_tunnel_ha_connections ${state.haConnections}\n`, { status: 200 });
    }
    if (url.endsWith(`/zones/${ZONE_ID}`) && method === 'GET') {
      return json({ success: true, result: { id: ZONE_ID, name: 'example.com', account: { id: ACCOUNT_ID } } });
    }
    if (url.endsWith(`/accounts/${ACCOUNT_ID}/cfd_tunnel`) && method === 'POST') {
      return json({ success: true, result: { id: TUNNEL_ID, name: 'mcp-io-test', account_tag: ACCOUNT_ID, config_src: 'cloudflare' } });
    }
    if (url.endsWith(`/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}`) && method === 'GET') {
      return json({ success: true, result: { id: TUNNEL_ID, name: 'mcp-io-test', account_tag: ACCOUNT_ID, config_src: 'cloudflare' } });
    }
    if (url.endsWith(`/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/configurations`) && method === 'GET') {
      return json({ success: true, result: { config: { ingress: state.ingress, 'warp-routing': state.warpRouting } } });
    }
    if (url.endsWith(`/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/configurations`) && method === 'PUT') {
      state.updateConfigCount += 1;
      const config = (body as { config: { ingress: Array<{ hostname?: string; service?: string }>; 'warp-routing'?: { enabled: boolean } } }).config;
      state.ingress = config.ingress;
      if (config['warp-routing']) state.warpRouting = config['warp-routing'];
      return json({ success: true, result: { config } });
    }
    if (url.endsWith(`/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/token`) && method === 'GET') {
      return json({ success: true, result: TOKEN });
    }
    if (url.includes(`/zones/${ZONE_ID}/dns_records?`) && method === 'GET') {
      return json({ success: true, result: state.dnsRecords });
    }
    if (url.includes(`/zones/${ZONE_ID}/dns_records/`) && method === 'PATCH') {
      state.updateDnsCount += 1;
      const recordId = url.split('/').at(-1);
      const index = state.dnsRecords.findIndex(record => record.id === recordId);
      if (index < 0) return json({ success: false, result: null }, 404);
      const updated = { ...state.dnsRecords[index], ...(body as object) } as typeof state.dnsRecords[number];
      state.dnsRecords[index] = updated;
      return json({ success: true, result: updated });
    }
    if (url.endsWith(`/zones/${ZONE_ID}/dns_records`) && method === 'POST') {
      state.createDnsCount += 1;
      const record = body as { type: string; name: string; content: string; proxied: boolean; comment: string };
      const created = { id: 'dns-record-1', ...record };
      state.dnsRecords.push(created);
      return json({ success: true, result: created });
    }
    return json({ success: false, errors: [{ message: `Unexpected mocked request: ${method} ${url}` }], result: null }, 404);
  };

  const options: ConstructorParameters<typeof CloudflareTunnelProvider>[0] = {
    executablePath: process.execPath,
    apiToken: 'cloudflare-api-secret',
    accountId: ACCOUNT_ID,
    zoneId: ZONE_ID,
    hostname: 'mcp.example.com',
    tunnelName: 'mcp-io-test',
    saveTunnelToken: async token => { state.savedToken = token; },
    getTunnelToken: async () => state.savedToken,
    persistMetadata: async metadata => { state.persisted.push(metadata); },
    apiOrigin: 'https://api.cloudflare.test/client/v4',
    fetcher,
    processFactory: processOptions => {
      state.processArgs = processOptions.args;
      state.processEnv = processOptions.env;
      return createManagedProcess({
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        secrets: processOptions.secrets,
      });
    },
    startupTimeoutMs: 800,
    ...overrides,
  };
  return { provider: new CloudflareTunnelProvider(options), state };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

describe('Cloudflare Tunnel provider', () => {
  it('provisions a remotely-managed tunnel, ingress, DNS and a SecretStorage token', async () => {
    const { provider, state } = createProvider();
    const prepared = await provider.prepare('http://127.0.0.1:3000');

    assert.equal(prepared.publicOrigin, 'https://mcp.example.com');
    assert.equal(state.savedToken, TOKEN);
    assert.equal(state.persisted[0]?.tunnelId, TUNNEL_ID);
    assert.equal(state.persisted[1]?.dnsRecordId, 'dns-record-1');
    assert.equal(state.updateConfigCount, 1);
    assert.equal(state.warpRouting.enabled, true);
    assert.equal(state.createDnsCount, 1);
    assert.deepEqual(state.ingress, [
      { hostname: 'mcp.example.com', service: 'http://127.0.0.1:3000' },
      { service: 'http_status:404' },
    ]);
    assert.equal(state.dnsRecords[0]?.content, `${TUNNEL_ID}.cfargotunnel.com`);
    assert.equal(state.dnsRecords[0]?.proxied, true);
    assert.ok(state.calls.some(call => call.url.includes('/client/v4/accounts/')));
    assert.ok(state.calls.some(call => call.url.includes('/client/v4/zones/')));
    assert.ok(state.calls.every(call => !call.url.includes('cloudflare-api-secret')));
    await provider.stop();
  });

  it('reconciles only the MCP-IO ingress target when the local port changes', async () => {
    const { provider, state } = createProvider();
    await provider.prepare('http://127.0.0.1:3000');
    await provider.reconcileLocalOrigin('http://127.0.0.1:4321');
    assert.equal(state.updateConfigCount, 2);
    assert.equal(state.ingress[0]?.service, 'http://127.0.0.1:4321');
    assert.equal(state.createDnsCount, 1);
  });

  it('starts cloudflared with a SecretStorage token and requires active HA connections', async () => {
    const { provider, state } = createProvider();
    const prepared = await provider.prepare('http://127.0.0.1:3000');
    await provider.start(prepared);
    assert.equal(await provider.isConnected(), true);
    assert.equal(state.savedToken, TOKEN);
    assert.equal(state.processEnv?.['TUNNEL_TOKEN'], TOKEN);
    assert.equal(state.processEnv?.['CLOUDFLARE_API_TOKEN'], undefined);
    assert.equal(state.processArgs.includes(TOKEN), false);
    await provider.stop();
    assert.equal(await provider.isConnected(), false);
  });

  it('fails startup and stops its managed process when the HA connection metric stays at zero', async () => {
    const { provider, state } = createProvider({ startupTimeoutMs: 550 });
    const prepared = await provider.prepare('http://127.0.0.1:3000');
    state.haConnections = 0;
    await assert.rejects(provider.start(prepared), /Timed out waiting for a Cloudflare Tunnel connection/);
    assert.equal(await provider.isConnected(), false);
  });

  it('rejects a zone belonging to another account before creating a tunnel', async () => {
    const { provider, state } = createProvider({
      fetcher: async input => {
        if (String(input).endsWith(`/zones/${ZONE_ID}`)) return json({ success: true, result: { id: ZONE_ID, name: 'example.com', account: { id: 'c'.repeat(32) } } });
        return json({ success: false, result: null }, 404);
      },
    });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /does not belong/);
    assert.equal(state.createDnsCount, 0);
  });

  it('rejects hostnames outside the selected zone', async () => {
    const { provider } = createProvider({ hostname: 'not-example.org' });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /must belong/);
  });

  it('updates only the saved DNS record carrying the MCP-IO ownership marker', async () => {
    const ownershipComment = `Managed by MCP-IO tunnel provider: ${TUNNEL_ID}`;
    const { provider, state } = createProvider({ tunnelId: TUNNEL_ID, dnsRecordId: 'owned-dns-record' });
    state.dnsRecords.push({ id: 'owned-dns-record', name: 'mcp.example.com', type: 'CNAME', content: 'old-tunnel.cfargotunnel.com', proxied: true, comment: ownershipComment });
    await provider.prepare('http://127.0.0.1:3000');
    assert.equal(state.updateDnsCount, 1);
    assert.equal(state.createDnsCount, 0);
    assert.equal(state.dnsRecords[0]?.content, `${TUNNEL_ID}.cfargotunnel.com`);
  });

  it('refuses to update an owned DNS record when other records share the hostname', async () => {
    const ownershipComment = `Managed by MCP-IO tunnel provider: ${TUNNEL_ID}`;
    const { provider, state } = createProvider({ tunnelId: TUNNEL_ID, dnsRecordId: 'owned-dns-record' });
    state.dnsRecords.push({ id: 'owned-dns-record', name: 'mcp.example.com', type: 'CNAME', content: 'old-tunnel.cfargotunnel.com', proxied: true, comment: ownershipComment });
    state.dnsRecords.push({ id: 'unrelated-aaaa', name: 'mcp.example.com', type: 'AAAA', content: '2001:db8::1', proxied: false });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /DNS conflict/);
    assert.equal(state.updateDnsCount, 0);
    assert.equal(state.createDnsCount, 0);
  });

  it('refuses to overwrite an unrelated DNS record', async () => {
    const { provider, state } = createProvider();
    state.dnsRecords.push({ id: 'existing-a-record', name: 'mcp.example.com', type: 'A', content: '192.0.2.10', proxied: false });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /DNS conflict/);
    assert.equal(state.createDnsCount, 0);
  });

  it('refuses to replace unrelated ingress rules on a saved tunnel', async () => {
    const { provider, state } = createProvider({ tunnelId: TUNNEL_ID });
    state.ingress.push({ hostname: 'other.example.com', service: 'http://127.0.0.1:4000' });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /unrelated routes/);
    assert.equal(state.updateConfigCount, 0);
    assert.equal(state.createDnsCount, 0);
  });

  it('requires a loopback metrics listener', () => {
    assert.throws(() => createProvider({ metricsHost: '0.0.0.0' }), /loopback/);
  });

  it('rejects a non-HTTPS Cloudflare API origin', () => {
    assert.throws(() => createProvider({ apiOrigin: 'http://api.cloudflare.test/client/v4' }), /HTTPS/);
  });

  it('redacts API credentials from Cloudflare error messages', async () => {
    const { provider } = createProvider({
      fetcher: async () => json({ success: false, errors: [{ message: 'invalid token cloudflare-api-secret' }], result: null }, 403),
    });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), error => {
      assert.equal((error as Error).message.includes('cloudflare-api-secret'), false);
      return true;
    });
  });
});
