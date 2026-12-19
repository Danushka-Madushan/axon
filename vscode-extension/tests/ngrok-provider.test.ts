import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Config } from '@ngrok/ngrok';
import { NgrokProvider, type NgrokListenerLike } from '../src/tunnel/providers/ngrok.js';

describe('ngrok SDK provider', () => {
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
});
