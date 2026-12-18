import { validateHostname, validateHttpsOrigin } from './url-validation.js';
import type { TunnelProviderId } from './types.js';

export interface NgrokTunnelSettings {
  readonly executablePath: string;
  readonly reservedDomain: string;
}
export interface CloudflareTunnelSettings {
  readonly executablePath: string;
  readonly accountId: string;
  readonly zoneId: string;
  readonly hostname: string;
  readonly tunnelName: string;
  readonly tunnelId: string;
  readonly dnsRecordId: string;
}
export interface TunnelSettings {
  readonly provider: TunnelProviderId;
  readonly ngrok: NgrokTunnelSettings;
  readonly cloudflare: CloudflareTunnelSettings;
}
export const TUNNEL_SETTINGS_KEY = 'mcp-io.tunnel.settings';

export const DEFAULT_TUNNEL_SETTINGS: TunnelSettings = {
  provider: 'external',
  ngrok: { executablePath: '', reservedDomain: '' },
  cloudflare: {
    executablePath: '',
    accountId: '',
    zoneId: '',
    hostname: '',
    tunnelName: 'mcp-io',
    tunnelId: '',
    dnsRecordId: '',
  },
};

export function normalizeTunnelSettings(value: unknown): TunnelSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_TUNNEL_SETTINGS;
  const input = value as Record<string, unknown>;
  const ngrok = input['ngrok'] && typeof input['ngrok'] === 'object' ? input['ngrok'] as Record<string, unknown> : {};
  const cloudflare = input['cloudflare'] && typeof input['cloudflare'] === 'object' ? input['cloudflare'] as Record<string, unknown> : {};
  const provider = input['provider'];
  return {
    provider: provider === 'ngrok' || provider === 'cloudflare' ? provider : 'external',
    ngrok: {
      executablePath: stringValue(ngrok['executablePath']),
      reservedDomain: stringValue(ngrok['reservedDomain']),
    },
    cloudflare: {
      executablePath: stringValue(cloudflare['executablePath']),
      accountId: stringValue(cloudflare['accountId']),
      zoneId: stringValue(cloudflare['zoneId']),
      hostname: stringValue(cloudflare['hostname']),
      tunnelName: stringValue(cloudflare['tunnelName']) || 'mcp-io',
      tunnelId: stringValue(cloudflare['tunnelId']),
      dnsRecordId: stringValue(cloudflare['dnsRecordId']),
    },
  };
}

export function validateTunnelSettings(settings: TunnelSettings): void {
  if (!['external', 'ngrok', 'cloudflare'].includes(settings.provider)) throw new Error('Select a supported tunnel provider.');
  if (settings.provider === 'ngrok') {
    validateExecutablePath(settings.ngrok.executablePath, 'ngrok');
    if (settings.ngrok.reservedDomain.trim()) validateHttpsOrigin(settings.ngrok.reservedDomain.trim());
    return;
  }
  if (settings.provider !== 'cloudflare') return;
  validateExecutablePath(settings.cloudflare.executablePath, 'cloudflared');
  if (!/^[a-f0-9]{32}$/i.test(settings.cloudflare.accountId.trim())) throw new Error('Cloudflare Account ID must be a 32-character hexadecimal ID.');
  if (!/^[a-f0-9]{32}$/i.test(settings.cloudflare.zoneId.trim())) throw new Error('Cloudflare Zone ID must be a 32-character hexadecimal ID.');
  validateHostname(settings.cloudflare.hostname);
  if (!settings.cloudflare.tunnelName.trim() || settings.cloudflare.tunnelName.length > 64 || /[\r\n\0]/.test(settings.cloudflare.tunnelName)) {
    throw new Error('Cloudflare tunnel name must contain 1–64 characters.');
  }
  if (settings.cloudflare.tunnelId && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(settings.cloudflare.tunnelId)) {
    throw new Error('Saved Cloudflare tunnel ID is invalid.');
  }
  if (settings.cloudflare.dnsRecordId && (settings.cloudflare.dnsRecordId.length > 128 || /[\r\n\0]/.test(settings.cloudflare.dnsRecordId))) {
    throw new Error('Saved Cloudflare DNS record ID is invalid.');
  }
}

function validateExecutablePath(value: string, provider: string): void {
  const path = value.trim();
  if (!path) return;
  const absolute = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\');
  if (!absolute) throw new Error(`The custom ${provider} executable path must be absolute.`);
  if (path.length > 1024 || /[\r\n\0]/.test(path)) throw new Error(`The custom ${provider} executable path is invalid.`);
}
function stringValue(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
