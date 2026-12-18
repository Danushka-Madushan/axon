import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createManagedProcess } from '../src/tunnel/process-manager.js';
import { NgrokProvider } from '../src/tunnel/providers/ngrok.js';

describe('ngrok provider', () => {
  it('uses a loopback Agent API, environment credentials and the active endpoint URL', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mcp-io-ngrok-'));
    let receivedArgs: readonly string[] = [];
    let receivedEnv: NodeJS.ProcessEnv | undefined;
    const provider = new NgrokProvider({
      executablePath: process.execPath,
      authtoken: 'test-ngrok-secret',
      configPath: join(directory, 'ngrok.yml'),
      fetcher: async input => {
        const url = String(input);
        if (url.endsWith('/api/endpoints')) {
          return new Response(JSON.stringify({ endpoints: [{
            name: 'mcp-io',
            url: 'https://assigned.ngrok.app',
            upstream: { url: 'http://127.0.0.1:3000' },
          }] }), { status: 200 });
        }
        return new Response('ok', { status: 404 });
      },
      processFactory: options => {
        receivedArgs = options.args;
        receivedEnv = options.env;
        return createManagedProcess({
          executable: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          secrets: options.secrets,
        });
      },
      startupTimeoutMs: 1000,
    });
    try {
      const prepared = await provider.prepare('http://127.0.0.1:3000');
      assert.equal(prepared.publicOrigin, 'https://assigned.ngrok.app');
      assert.ok(receivedArgs.includes('http'));
      assert.ok(receivedArgs.includes('http://127.0.0.1:3000'));
      assert.equal(receivedEnv?.['NGROK_AUTHTOKEN'], 'test-ngrok-secret');
      const config = await readFile(join(directory, 'ngrok.yml'), 'utf8');
      assert.match(config, /web_addr: 127\.0\.0\.1:4040/);
      await provider.start(prepared);
      assert.equal(await provider.isConnected(), true);
    } finally {
      await provider.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops its managed process when endpoint discovery times out', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mcp-io-ngrok-timeout-'));
    let managed: ReturnType<typeof createManagedProcess> | undefined;
    const provider = new NgrokProvider({
      executablePath: process.execPath,
      authtoken: 'test-ngrok-secret',
      configPath: join(directory, 'ngrok.yml'),
      fetcher: async () => new Response(JSON.stringify({ endpoints: [] }), { status: 200 }),
      processFactory: options => {
        managed = createManagedProcess({ executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], secrets: options.secrets });
        return managed;
      },
      startupTimeoutMs: 20,
    });
    try {
      await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /Timed out waiting for ngrok/);
      assert.ok(managed);
      const exit = await managed.exited;
      assert.ok(exit.code !== null || exit.signal !== null);
    } finally {
      await provider.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects an Agent API configured on a non-loopback interface', () => {
    assert.throws(() => new NgrokProvider({
      executablePath: process.execPath,
      authtoken: 'token',
      configPath: join(tmpdir(), 'ngrok.yml'),
      agentApiOrigin: 'http://0.0.0.0:4040',
    }), /loopback/);
  });

  it('requires an HTTPS reserved domain', () => {
    assert.throws(() => new NgrokProvider({
      executablePath: process.execPath,
      authtoken: 'token',
      configPath: join(tmpdir(), 'ngrok.yml'),
      reservedDomain: 'http://example.ngrok.app',
    }), /HTTPS/);
  });
});
