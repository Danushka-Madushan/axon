import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Config } from '@ngrok/ngrok';
import { NgrokProvider, validateNgrokAuthtoken, type NgrokListenerLike } from '../src/tunnel/providers/ngrok.js';

describe('ngrok SDK provider', () => {
  it('validates an Authtoken through an SDK session without opening an endpoint', async () => {
    let suppliedToken = '';
    let closed = false;
    await validateNgrokAuthtoken('  valid-token  ', async (token) => {
      suppliedToken = token;
      return { close: async () => { closed = true; } };
    });
    assert.equal(suppliedToken, 'valid-token');
    assert.equal(closed, true);
  });

  it('returns a sanitized error when SDK Authtoken validation fails', async () => {
    await assert.rejects(
      validateNgrokAuthtoken('sensitive-token', async () => { throw new Error('invalid credential sensitive-token'); }),
      (error: unknown) => error instanceof Error
        && /invalid credential/.test(error.message)
        && !error.message.includes('sensitive-token'),
    );
  });

  it('opens a listener with authtoken and optional reserved domain', async () => {
    let receivedConfig: Config | undefined;
    let closed = false;
    let activeUrl: string | null = 'https://custom.ngrok.app';
    const listener: NgrokListenerLike = {
      url: () => activeUrl,
      close: async () => {
        closed = true;
        activeUrl = null;
      },
    };
    const provider = new NgrokProvider({
      authtoken: 'test-ngrok-secret',
      reservedDomain: 'https://custom.ngrok.app/',
      forward: async (config) => {
        receivedConfig = config;
        return listener;
      },
    });

    try {
      const prepared = await provider.prepare('http://127.0.0.1:3000');
      assert.equal(prepared.publicOrigin, 'https://custom.ngrok.app');
      assert.equal(receivedConfig?.addr, 'http://127.0.0.1:3000');
      assert.equal(receivedConfig?.authtoken, 'test-ngrok-secret');
      assert.equal(receivedConfig?.domain, 'custom.ngrok.app');
      await provider.start(prepared);
      assert.equal(await provider.isConnected(), true);
    } finally {
      await provider.stop();
      assert.equal(closed, true);
      assert.equal(await provider.isConnected(), false);
    }
  });

  it('closes the listener if ngrok returns no URL', async () => {
    let closed = false;
    const provider = new NgrokProvider({
      authtoken: 'test-ngrok-secret',
      forward: async () => ({
        url: () => null,
        close: async () => { closed = true; },
      }),
    });

    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /without a public HTTPS URL/);
    assert.equal(closed, true);
    assert.equal(await provider.isConnected(), false);
  });

  it('requires an authtoken', () => {
    assert.throws(() => new NgrokProvider({ authtoken: '   ' }), /Authtoken/);
  });

  it('requires an HTTPS reserved domain when provided', () => {
    assert.throws(() => new NgrokProvider({
      authtoken: 'token',
      reservedDomain: 'http://example.ngrok.app',
    }), /HTTPS/);
  });

  it('accepts a reserved domain without an https:// prefix', async () => {
    let receivedDomain: string | undefined;
    const provider = new NgrokProvider({
      authtoken: 'test-ngrok-secret',
      reservedDomain: 'custom.ngrok.app',
      forward: async (config) => {
        receivedDomain = config.domain;
        return {
          url: () => 'https://custom.ngrok.app',
          close: async () => undefined,
        };
      },
    });
    try {
      const prepared = await provider.prepare('http://127.0.0.1:3000');
      assert.equal(receivedDomain, 'custom.ngrok.app');
      assert.equal(prepared.publicOrigin, 'https://custom.ngrok.app');
    } finally {
      await provider.stop();
    }
  });

  it('falls back without domain if binding the reserved domain fails', async () => {
    const calls: Config[] = [];
    const warnings: string[] = [];
    const provider = new NgrokProvider({
      authtoken: 'test-ngrok-secret',
      reservedDomain: 'taken.ngrok-free.dev',
      logger: (level, message) => {
        if (level === 'warn') warnings.push(message);
      },
      forward: async (config) => {
        calls.push(config);
        if (config.domain) throw new Error('ERR_NGROK_334: endpoint already online');
        return {
          url: () => 'https://ephemeral-example.ngrok-free.app',
          close: async () => undefined,
        };
      },
    });
    try {
      const prepared = await provider.prepare('http://127.0.0.1:3000');
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.domain, 'taken.ngrok-free.dev');
      assert.equal(calls[1]?.domain, undefined);
      assert.equal(prepared.publicOrigin, 'https://ephemeral-example.ngrok-free.app');
      assert.ok(warnings.some(message => message.includes('taken.ngrok-free.dev')));
    } finally {
      await provider.stop();
    }
  });

  it('does not retry without a reserved domain when authentication fails', async () => {
    let calls = 0;
    const provider = new NgrokProvider({
      authtoken: 'invalid-token',
      reservedDomain: 'reserved.ngrok.app',
      forward: async () => {
        calls += 1;
        throw new Error('authentication failed: ERR_NGROK_105');
      },
    });
    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /authentication failed/);
    assert.equal(calls, 1);
    assert.equal(await provider.isConnected(), false);
  });

  it('reports SDK disconnects and recognizes a subsequent reconnection', async () => {
    let statusChange: ((status: string) => void) | undefined;
    let disconnected = 0;
    let reconnected = 0;
    const provider = new NgrokProvider({
      authtoken: 'test-ngrok-secret',
      onDisconnect: () => { disconnected += 1; },
      onReconnect: () => { reconnected += 1; },
      forward: async (config) => {
        statusChange = config.onStatusChange;
        return { url: () => 'https://example.ngrok.app', close: async () => undefined };
      },
    });
    try {
      await provider.prepare('http://127.0.0.1:3000');
      assert.equal(await provider.isConnected(), true);
      statusChange?.('closed');
      assert.equal(disconnected, 1);
      assert.equal(await provider.isConnected(), true, 'a short disconnect is allowed time to reconnect');
      statusChange?.('connected');
      assert.equal(reconnected, 1);
      assert.equal(await provider.isConnected(), true);
    } finally {
      await provider.stop();
    }
  });
});
