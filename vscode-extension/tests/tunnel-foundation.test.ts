import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TunnelCredentials } from '../src/tunnel/credentials.js';
import { validateHostname, validateHttpsOrigin } from '../src/tunnel/url-validation.js';
import { localTunnelOrigin } from '../src/tunnel/types.js';
import { TunnelManager } from '../src/tunnel/manager.js';
import type { TunnelProvider } from '../src/tunnel/types.js';

describe('tunnel foundation', () => {
  it('validates and normalizes HTTPS origins', () => {
    assert.equal(validateHttpsOrigin('https://example.com/'), 'https://example.com');
    assert.equal(validateHttpsOrigin('example.com'), 'https://example.com');
    assert.equal(validateHttpsOrigin('  mcp.example.com  '), 'https://mcp.example.com');
    for (const value of ['http://example.com', 'https:/example.com', 'https:example.com', 'https:///example.com', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/?q=1']) {
      assert.throws(() => validateHttpsOrigin(value));
    }
  });

  it('validates hostnames without accepting URLs or ports', () => {
    assert.equal(validateHostname(' Tunnel.Example.com. '), 'tunnel.example.com');
    for (const value of ['', 'https://example.com', 'example.com:443', '-bad.example', 'bad..example']) assert.throws(() => validateHostname(value));
  });

  it('validates local forwarding ports', () => {
    assert.equal(localTunnelOrigin(3000), 'http://127.0.0.1:3000');
    assert.throws(() => localTunnelOrigin(0));
    assert.throws(() => localTunnelOrigin(65536));
  });

  it('stores provider credentials only through the secret-store abstraction', async () => {
    const values = new Map<string, string>();
    const credentials = new TunnelCredentials({
      get: async key => values.get(key),
      store: async (key, value) => { values.set(key, value); },
      delete: async key => { values.delete(key); },
    });
    await credentials.saveNgrokToken('  secret-token  ');
    assert.equal(await credentials.getNgrokToken(), 'secret-token');
    await credentials.removeNgrokToken();
    assert.equal(await credentials.getNgrokToken(), undefined);
    await assert.rejects(credentials.saveNgrokToken('bad\ntoken'));
  });

  it('keeps External / Manual mode without owning a process', async () => {
    const manager = new TunnelManager({ provider: null, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    assert.equal(await manager.prepare(), 'https://manual.example.com');
    assert.equal(manager.getSnapshot().provider, 'external');
    assert.equal(manager.getSnapshot().managed, false);
  });

  it('marks an actually disconnected provider failed immediately and recovers when it reconnects', async () => {
    let connected = true;
    const warnings: string[] = [];
    const provider: TunnelProvider = {
      id: 'ngrok',
      prepare: async () => ({ publicOrigin: 'https://stable.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => connected,
      stop: async () => undefined,
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({
      provider,
      external: { publicOrigin: 'https://manual.example.com' },
      localPort: 3000,
      logger: (level, message) => { if (level === 'warn') warnings.push(message); },
    });
    await manager.prepare();
    await manager.start();
    assert.equal(manager.getSnapshot().state, 'connected');
    connected = false;
    assert.equal((await manager.refreshHealth()).state, 'failed');
    assert.equal(warnings.length, 0);
    connected = true;
    const recovered = await manager.refreshHealth();
    assert.equal(recovered.state, 'connected');
    assert.equal(recovered.lastError, null);
    assert.ok(recovered.lastConnectedAt);
    await manager.stop();
  });

  it('does not treat initial public-edge propagation failures as a dead provider', async () => {
    let publicChecks = 0;
    const provider: TunnelProvider = {
      id: 'cloudflare',
      prepare: async () => ({ publicOrigin: 'https://quick.trycloudflare.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => true,
      stop: async () => undefined,
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({
      provider,
      external: { publicOrigin: 'https://manual.example.com' },
      localPort: 3000,
      publicHealthCheck: async () => { publicChecks += 1; return false; },
    });
    await manager.prepare();
    await manager.start();
    assert.equal((await manager.refreshHealth()).state, 'connected');
    assert.equal(publicChecks, 0);
    await manager.stop();
  });

  it('monitors public HTTPS reachability separately from provider API health', async () => {
    let publicReachable = true;
    const warnings: string[] = [];
    const provider: TunnelProvider = {
      id: 'cloudflare',
      prepare: async () => ({ publicOrigin: 'https://mcp.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => true,
      stop: async () => undefined,
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({
      provider,
      external: { publicOrigin: 'https://manual.example.com' },
      localPort: 3000,
      logger: (level, message) => { if (level === 'warn') warnings.push(message); },
      publicHealthCheck: async () => publicReachable,
      healthGracePeriodMs: 0,
    });
    await manager.prepare();
    await manager.start();
    publicReachable = false;
    // Two transient failures log warnings without marking the tunnel failed.
    assert.equal((await manager.refreshHealth()).state, 'connected');
    assert.equal((await manager.refreshHealth()).state, 'connected');
    assert.equal(manager.getSnapshot().lastError, null);
    assert.equal(warnings.length, 2);
    // Recovery resets the consecutive failure counter.
    publicReachable = true;
    assert.equal((await manager.refreshHealth()).state, 'connected');
    publicReachable = false;
    assert.equal((await manager.refreshHealth()).state, 'connected');
    assert.equal((await manager.refreshHealth()).state, 'connected');
    const failed = await manager.refreshHealth();
    assert.equal(failed.state, 'failed');
    assert.match(failed.lastError ?? '', /public HTTPS endpoint/);
    publicReachable = true;
    assert.equal((await manager.refreshHealth()).state, 'connected');
    await manager.stop();
  });

  it('rolls back provider preparation failures and records a failed state', async () => {
    let stopped = 0;
    const provider: TunnelProvider = {
      id: 'cloudflare',
      prepare: async () => { throw new Error('Cloudflare API unavailable'); },
      start: async () => undefined,
      isConnected: async () => false,
      stop: async () => { stopped += 1; },
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    await assert.rejects(manager.prepare(), /Cloudflare API unavailable/);
    assert.equal(stopped, 1);
    assert.equal(manager.getSnapshot().state, 'failed');
    assert.match(manager.getSnapshot().lastError ?? '', /Cloudflare API unavailable/);
  });

  it('updates its local forwarding origin only after provider reconciliation succeeds', async () => {
    let reconciledOrigin = '';
    const provider: TunnelProvider = {
      id: 'cloudflare',
      prepare: async () => ({ publicOrigin: 'https://mcp.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => true,
      stop: async () => undefined,
      reconcileLocalOrigin: async origin => { reconciledOrigin = origin; },
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    await manager.reconcilePort(4321);
    assert.equal(reconciledOrigin, 'http://127.0.0.1:4321');
    assert.equal(manager.getSnapshot().localOrigin, 'http://127.0.0.1:4321');
  });

  it('keeps the previous local origin when provider reconciliation fails', async () => {
    const provider: TunnelProvider = {
      id: 'ngrok',
      prepare: async () => ({ publicOrigin: 'https://mcp.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => true,
      stop: async () => undefined,
      reconcileLocalOrigin: async () => { throw new Error('provider rejected port update'); },
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    await assert.rejects(manager.reconcilePort(4321), /provider rejected port update/);
    assert.equal(manager.getSnapshot().localOrigin, 'http://127.0.0.1:3000');
    assert.match(manager.getSnapshot().lastError ?? '', /Could not update tunnel target/);
  });

  it('supports repeated prepare/start/stop cycles without reusing stale provider sessions', async () => {
    let prepared = 0;
    let started = 0;
    let stopped = 0;
    const provider: TunnelProvider = {
      id: 'ngrok',
      prepare: async () => ({ publicOrigin: 'https://stable.example.com', session: { id: ++prepared } }),
      start: async () => { started += 1; },
      isConnected: async () => true,
      stop: async () => { stopped += 1; },
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await manager.prepare();
      await manager.start();
      await manager.stop();
    }
    assert.equal(prepared, 3);
    assert.equal(started, 3);
    assert.equal(stopped, 3);
    assert.equal(manager.getSnapshot().state, 'stopped');
  });

  it('rolls back a provider when health verification fails', async () => {
    let stopped = 0;
    const provider: TunnelProvider = {
      id: 'ngrok',
      prepare: async () => ({ publicOrigin: 'https://stable.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => false,
      stop: async () => { stopped += 1; },
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    await manager.prepare();
    await assert.rejects(manager.start(), /health check/);
    assert.equal(stopped, 1);
    assert.equal(manager.getSnapshot().state, 'failed');
  });
});
