import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_TUNNEL_SETTINGS, normalizeTunnelSettings, validateTunnelSettings } from '../src/tunnel/settings.js';

describe('tunnel settings', () => {
  it('normalizes missing persisted values without secrets', () => {
    assert.deepEqual(normalizeTunnelSettings(undefined), DEFAULT_TUNNEL_SETTINGS);
    const normalized = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { reservedDomain: 'https://mcp.example.com', authtoken: 'never-persist-this-secret' },
    });
    assert.equal(normalized.provider, 'ngrok');
    assert.equal(normalized.ngrok.reservedDomain, 'https://mcp.example.com');
    assert.equal('authtoken' in normalized.ngrok, false);
    assert.equal(JSON.stringify(normalized).includes('never-persist-this-secret'), false);
  });

  it('validates ngrok random and reserved HTTPS domain modes', () => {
    const randomMode = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { domainMode: 'random', reservedDomain: 'http://ignored-in-random-mode.example' },
    });
    assert.equal(randomMode.ngrok.domainMode, 'random');
    assert.doesNotThrow(() => validateTunnelSettings(randomMode));

    const validReserved = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { domainMode: 'reserved', reservedDomain: 'https://mcp.example.com' },
    });
    assert.doesNotThrow(() => validateTunnelSettings(validReserved));

    const validBareDomain = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { domainMode: 'reserved', reservedDomain: 'your-domain.ngrok.app' },
    });
    assert.doesNotThrow(() => validateTunnelSettings(validBareDomain));

    const missingReserved = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { domainMode: 'reserved', reservedDomain: '' },
    });
    assert.throws(() => validateTunnelSettings(missingReserved), /reserved HTTPS domain/i);

    const invalidOrigin = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { domainMode: 'reserved', reservedDomain: 'http://mcp.example.com' },
    });
    assert.throws(() => validateTunnelSettings(invalidOrigin), /HTTPS/);

    const legacyInferred = normalizeTunnelSettings({
      provider: 'ngrok',
      ngrok: { reservedDomain: 'https://legacy.ngrok.app' },
    });
    assert.equal(legacyInferred.ngrok.domainMode, 'reserved');
  });

  it('validates optional absolute cloudflared executable path', () => {
    const valid = normalizeTunnelSettings({
      provider: 'cloudflare',
      cloudflare: { executablePath: 'C:\\tools\\cloudflared.exe' },
    });
    assert.doesNotThrow(() => validateTunnelSettings(valid));
    const relative = normalizeTunnelSettings({
      provider: 'cloudflare',
      cloudflare: { executablePath: './cloudflared' },
    });
    assert.throws(() => validateTunnelSettings(relative), /absolute/);
  });
});
