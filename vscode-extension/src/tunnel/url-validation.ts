export function validateHttpsOrigin(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('Public URL must be a valid HTTPS origin.'); }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) throw new Error('Public URL must be a clean HTTPS origin without credentials, a path, query or fragment.');
  return parsed.origin;
}
export function validateHostname(value: string): string {
  const hostname = value.trim().toLowerCase().replace(/\.$/, '');
  if (hostname.length > 253 || hostname.length === 0 || hostname.includes('://') || hostname.includes('/') || hostname.includes(':') || hostname.split('.').some(label => label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw new Error('Enter a valid hostname without a scheme, port or path.');
  return hostname;
}
