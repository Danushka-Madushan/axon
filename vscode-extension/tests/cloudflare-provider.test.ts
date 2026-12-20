import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createManagedProcess } from '../src/tunnel/process-manager.js';
import { CloudflareTunnelProvider } from '../src/tunnel/providers/cloudflare.js';

describe('Cloudflare Quick Tunnel provider', () => {
  it('spawns cloudflared quick tunnel and extracts the trycloudflare.com URL', async () => {
    let capturedArgs: readonly string[] = [];
    const provider = new CloudflareTunnelProvider({
      executablePath: 'cloudflared',
      readyTimeoutMs: 2_000,
      spawnProcess: (options) => {
        capturedArgs = options.args;
        return createManagedProcess({
          executable: process.execPath,
          args: ['-e', 'console.log("Your quick Tunnel has been created! https://example-mcp-io.trycloudflare.com"); setInterval(() => {}, 1000);'],
        });
      },
    });

    try {
      const prepared = await provider.prepare('http://127.0.0.1:3000');
      assert.equal(prepared.publicOrigin, 'https://example-mcp-io.trycloudflare.com');
      assert.deepEqual(capturedArgs, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:3000']);
      await provider.start(prepared);
      assert.equal(await provider.isConnected(), true);
    } finally {
      await provider.stop();
      assert.equal(await provider.isConnected(), false);
    }
  });

  it('rejects non-loopback local origins', async () => {
    const provider = new CloudflareTunnelProvider({ executablePath: 'cloudflared' });
    await assert.rejects(provider.prepare('https://example.com'), /loopback/);
  });

  it('fails cleanly when cloudflared exits before printing a URL', async () => {
    const provider = new CloudflareTunnelProvider({
      executablePath: 'cloudflared',
      readyTimeoutMs: 2_000,
      spawnProcess: () => createManagedProcess({
        executable: process.execPath,
        args: ['-e', 'console.error("boom"); process.exit(1);'],
      }),
    });

    await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /exited before creating a Quick Tunnel URL/);
    assert.equal(await provider.isConnected(), false);
  });

  it('stops the process when Quick Tunnel URL discovery times out', async () => {
    let managed: ReturnType<typeof createManagedProcess> | undefined;
    const provider = new CloudflareTunnelProvider({
      executablePath: 'cloudflared',
      readyTimeoutMs: 200,
      spawnProcess: () => {
        managed = createManagedProcess({
          executable: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000);'],
        });
        return managed;
      },
    });

    try {
      await assert.rejects(provider.prepare('http://127.0.0.1:3000'), /Timed out waiting for cloudflared/);
      assert.ok(managed);
      const exit = await managed.exited;
      assert.ok(exit.code !== null || exit.signal !== null);
    } finally {
      await provider.stop();
    }
  });

  it('notifies the extension when the managed cloudflared process exits unexpectedly', async () => {
    let disconnectedResolve!: () => void;
    const disconnected = new Promise<void>((resolve) => { disconnectedResolve = resolve; });
    const provider = new CloudflareTunnelProvider({
      executablePath: 'cloudflared',
      readyTimeoutMs: 2_000,
      onDisconnect: disconnectedResolve,
      spawnProcess: () => createManagedProcess({
        executable: process.execPath,
        args: ['-e', 'console.log("https://short-lived.trycloudflare.com"); setTimeout(() => process.exit(1), 150);'],
      }),
    });
    await provider.prepare('http://127.0.0.1:3000');
    await disconnected;
    assert.equal(await provider.isConnected(), false);
    await provider.stop();
  });
});
