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
    for (const value of ['http://example.com', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/?q=1']) {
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
    await assert.rejects(credentials.saveCloudflareApiToken('bad\ntoken'));
  });

  it('keeps External / Manual mode without owning a process', async () => {
    const manager = new TunnelManager({ provider: null, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    assert.equal(await manager.prepare(), 'https://manual.example.com');
    assert.equal(manager.getSnapshot().provider, 'external');
    assert.equal(manager.getSnapshot().managed, false);
  });

  it('monitors provider health and recovers its status when connectivity returns', async () => {
    let connected = true;
    const provider: TunnelProvider = {
      id: 'ngrok',
      prepare: async () => ({ publicOrigin: 'https://stable.example.com', session: {} }),
      start: async () => undefined,
      isConnected: async () => connected,
      stop: async () => undefined,
      reconcileLocalOrigin: async () => undefined,
    };
    const manager = new TunnelManager({ provider, external: { publicOrigin: 'https://manual.example.com' }, localPort: 3000 });
    await manager.prepare();
    await manager.start();
    assert.equal(manager.getSnapshot().state, 'connected');
    connected = false;
    assert.equal((await manager.refreshHealth()).state, 'failed');
    connected = true;
    const recovered = await manager.refreshHealth();
    assert.equal(recovered.state, 'connected');
    assert.equal(recovered.lastError, null);
    assert.ok(recovered.lastConnectedAt);
    await manager.stop();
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
