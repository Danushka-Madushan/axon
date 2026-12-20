import { validateHttpsOrigin } from './url-validation.js';
import type { TunnelProviderId } from './types.js';

export type NgrokDomainMode = 'random' | 'reserved';

export interface NgrokTunnelSettings {
  readonly domainMode: NgrokDomainMode;
  readonly reservedDomain: string;
}
export interface CloudflareTunnelSettings {
  readonly executablePath: string;
}
export interface TunnelSettings {
  readonly provider: TunnelProviderId;
  readonly ngrok: NgrokTunnelSettings;
  readonly cloudflare: CloudflareTunnelSettings;
}
export const TUNNEL_SETTINGS_KEY = 'mcp-io.tunnel.settings';

export const DEFAULT_TUNNEL_SETTINGS: TunnelSettings = {
  provider: 'external',
  ngrok: { domainMode: 'random', reservedDomain: '' },
  cloudflare: { executablePath: '' },
};

export function normalizeTunnelSettings(value: unknown): TunnelSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_TUNNEL_SETTINGS;
  const input = value as Record<string, unknown>;
  const ngrok = input['ngrok'] && typeof input['ngrok'] === 'object' ? input['ngrok'] as Record<string, unknown> : {};
  const cloudflare = input['cloudflare'] && typeof input['cloudflare'] === 'object' ? input['cloudflare'] as Record<string, unknown> : {};
  const provider = input['provider'];
  const reservedDomain = stringValue(ngrok['reservedDomain']);
  const rawMode = ngrok['domainMode'];
  const domainMode: NgrokDomainMode = rawMode === 'reserved' || rawMode === 'random'
    ? rawMode
    : reservedDomain ? 'reserved' : 'random';
  return {
    provider: provider === 'ngrok' || provider === 'cloudflare' ? provider : 'external',
    ngrok: {
      domainMode,
      reservedDomain,
    },
    cloudflare: {
      executablePath: stringValue(cloudflare['executablePath']),
    },
  };
}

export function normalizeNgrokReservedDomain(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  return validateHttpsOrigin(candidate);
}

export function validateTunnelSettings(settings: TunnelSettings): void {
  if (!['external', 'ngrok', 'cloudflare'].includes(settings.provider)) throw new Error('Select a supported tunnel provider.');
  if (settings.provider === 'ngrok') {
    if (settings.ngrok.domainMode !== 'random' && settings.ngrok.domainMode !== 'reserved') {
      throw new Error('Select either Random URL or Reserved domain for ngrok.');
    }
    if (settings.ngrok.domainMode === 'reserved') {
      if (!settings.ngrok.reservedDomain.trim()) throw new Error('Enter a reserved HTTPS domain or switch ngrok to Random URL.');
      normalizeNgrokReservedDomain(settings.ngrok.reservedDomain);
    }
    return;
  }
  if (settings.provider !== 'cloudflare') return;
  validateExecutablePath(settings.cloudflare.executablePath, 'cloudflared');
}

function validateExecutablePath(value: string, provider: string): void {
  const path = value.trim();
  if (!path) return;
  const absolute = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\');
  if (!absolute) throw new Error(`The custom ${provider} executable path must be absolute.`);
  if (path.length > 1024 || /[\r\n\0]/.test(path)) throw new Error(`The custom ${provider} executable path is invalid.`);
}
function stringValue(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
