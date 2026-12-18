import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_TUNNEL_SETTINGS, normalizeTunnelSettings, validateTunnelSettings } from '../src/tunnel/settings.js';

describe('tunnel settings', () => {
  it('normalizes missing persisted values without secrets', () => {
    assert.deepEqual(normalizeTunnelSettings(undefined), DEFAULT_TUNNEL_SETTINGS);
    const normalized = normalizeTunnelSettings({ provider: 'ngrok', ngrok: { executablePath: 'ngrok', authtoken: 'never-persist-this-secret' } });
    assert.equal(normalized.provider, 'ngrok');
    assert.equal(normalized.ngrok.executablePath, 'ngrok');
    assert.equal('token' in normalized.ngrok, false);
    assert.equal(JSON.stringify(normalized).includes('never-persist-this-secret'), false);
  });

  it('validates absolute executable overrides and reserved HTTPS origins', () => {
    const settings = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { executablePath: 'C:\\tools\\ngrok.exe', reservedDomain: 'https://mcp.example.com' },
    });
    assert.doesNotThrow(() => validateTunnelSettings(settings));
    const relative = normalizeTunnelSettings({ provider: 'ngrok', ngrok: { executablePath: './ngrok' } });
    assert.throws(() => validateTunnelSettings(relative), /absolute/);
    const invalidOrigin = normalizeTunnelSettings({ provider: 'ngrok', ngrok: { reservedDomain: 'http://mcp.example.com' } });
    assert.throws(() => validateTunnelSettings(invalidOrigin), /HTTPS/);
  });

  it('requires valid Cloudflare account, zone, hostname and tunnel metadata', () => {
    const settings = normalizeTunnelSettings({
      provider: 'cloudflare',
      cloudflare: {
        accountId: 'a'.repeat(32),
        zoneId: 'b'.repeat(32),
        hostname: 'mcp.example.com',
        tunnelName: 'mcp-io',
        tunnelId: '12345678-1234-4abc-8def-1234567890ab',
        dnsRecordId: 'dns-record-id',
      },
    });
    assert.doesNotThrow(() => validateTunnelSettings(settings));
    assert.throws(() => validateTunnelSettings({ ...settings, cloudflare: { ...settings.cloudflare, hostname: 'bad..example.com' } }), /valid hostname/);
    assert.throws(() => validateTunnelSettings({ ...settings, cloudflare: { ...settings.cloudflare, accountId: 'bad' } }), /Account ID/);
  });
});
