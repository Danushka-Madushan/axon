import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CLOUDFLARED_INSTALL_GUIDE_URL, detectCli, detectCloudflaredCli } from '../src/tunnel/cli-detector.js';
import { createManagedProcess } from '../src/tunnel/process-manager.js';

describe('tunnel process and CLI foundation', () => {
  it('detects an executable and reads its version without a shell', async () => {
    const result = await detectCli({ executable: 'node', customPath: process.execPath, versionArgs: ['--version'] });
    assert.equal(result.installed, true);
    assert.equal(result.executablePath, process.execPath);
    assert.match(result.version ?? '', /^v\d+/);
  });

  it('discovers Windows executables from the extension-host PATH and applies the .exe suffix', async () => {
    let checkedPath = '';
    const result = await detectCli({
      executable: 'cloudflared',
      platform: 'win32',
      env: { PATH: 'C:\\Tools;C:\\Other', USERPROFILE: 'C:\\Users\\dev' },
      versionArgs: ['--version'],
      accessPath: async path => { checkedPath = path; },
      executeVersion: async (path, args) => {
        assert.equal(path, 'C:\\Tools\\cloudflared.exe');
        assert.deepEqual(args, ['--version']);
        return { stdout: 'cloudflared version 2026.1.0', stderr: '' };
      },
    });
    assert.equal(checkedPath, 'C:\\Tools\\cloudflared.exe');
    assert.equal(result.installed, true);
    assert.equal(result.version?.includes('2026.1.0'), true);
  });

  it('checks common macOS installation locations when PATH does not include Homebrew', async () => {
    let checkedPath = '';
    const result = await detectCli({
      executable: 'ngrok',
      platform: 'darwin',
      env: { PATH: '', HOME: '/Users/dev' },
      accessPath: async path => { checkedPath = path; },
      executeVersion: async () => ({ stdout: 'ngrok version 3.20.0', stderr: '' }),
    });
    assert.equal(checkedPath, '/opt/homebrew/bin/ngrok');
    assert.equal(result.installed, true);
  });

  it('uses Linux PATH entries from the extension host environment', async () => {
    let checkedPath = '';
    const result = await detectCli({
      executable: 'ngrok',
      platform: 'linux',
      env: { PATH: '/opt/tools:/usr/bin', HOME: '/home/dev' },
      accessPath: async path => { checkedPath = path; },
      executeVersion: async () => ({ stdout: 'ngrok version 3.20.0', stderr: '' }),
    });
    assert.equal(checkedPath, '/opt/tools/ngrok');
    assert.equal(result.installed, true);
  });

  it('provides official cloudflared installation guidance and detects its CLI version', async () => {
    const result = await detectCloudflaredCli({ customPath: process.execPath });
    assert.equal(result.installed, true);
    assert.equal(result.version?.startsWith('v'), true);
    assert.equal(CLOUDFLARED_INSTALL_GUIDE_URL.startsWith('https://developers.cloudflare.com/'), true);
  });

  it('rejects relative custom executable paths', async () => {
    const result = await detectCli({ executable: 'ngrok', customPath: './ngrok' });
    assert.equal(result.installed, false);
    assert.match(result.error ?? '', /absolute/);
  });

  it('redacts secrets even when output is split across chunks', async () => {
    const logged: string[] = [];
    const secret = 'tunnel-secret-value';
    const child = createManagedProcess({
      executable: process.execPath,
      args: ['-e', `process.stdout.write('prefix-tunnel-'); setTimeout(() => process.stdout.write('secret-value-suffix'), 20)`],
      secrets: [secret],
      logger: (_level, message) => logged.push(message),
    });
    await child.exited;
    assert.equal(child.output().includes(secret), false);
    assert.equal(logged.join('').includes(secret), false);
    assert.match(child.output(), /prefix-\[REDACTED\]-suffix/);
  });

  it('reports unexpected child-process exits and keeps stop idempotent', async () => {
    const child = createManagedProcess({
      executable: process.execPath,
      args: ['-e', "process.stdout.write('ready'); setTimeout(() => process.exit(17), 20)"],
    });
    const result = await child.exited;
    assert.equal(result.code, 17);
    assert.match(child.output(), /ready/);
    await child.stop();
    await child.stop();
  });

  it('bounds captured output and stops only its owned process', async () => {
    const child = createManagedProcess({
      executable: process.execPath,
      args: ['-e', `process.stdout.write('x'.repeat(12000)); setInterval(() => {}, 1000)`],
      maxOutputBytes: 2048,
    });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.ok(Buffer.byteLength(child.output()) <= 2048);
    await child.stop();
    const result = await child.exited;
    assert.ok(result.code !== null || result.signal !== null);
  });
});
