import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';

const MAX_METADATA_BYTES = 64 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;

const clientMetadataSchema = z.object({
  client_id: z.string().url(),
  client_name: z.string().min(1).max(160),
  redirect_uris: z.array(z.string().url()).min(1).max(20),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  client_uri: z.string().url().optional(),
});

export type ClientMetadata = z.infer<typeof clientMetadataSchema>;

interface CacheEntry {
  readonly expiresAt: number;
  readonly metadata: ClientMetadata;
}

const metadataCache = new Map<string, CacheEntry>();

function assertPublicAddress(address: string): void {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    throw new Error('Client metadata host resolved to an invalid IP address.');
  }
  if (parsed.range() !== 'unicast') {
    throw new Error('Client metadata URLs must resolve only to public unicast IP addresses.');
  }
}

function validateClientId(clientId: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new Error('client_id must be an HTTPS Client ID Metadata Document URL.');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname.length === 0 ||
    url.pathname === '/' ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    throw new Error('client_id must be an HTTPS URL with a path and no credentials or fragment.');
  }
  return url;
}

async function fetchPinnedHttps(url: URL): Promise<Buffer> {
  const hostname = url.hostname;
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true, verbatim: true });

  if (addresses.length === 0) throw new Error('Client metadata host did not resolve.');
  for (const item of addresses) assertPublicAddress(item.address);
  const pinned = addresses[0];
  if (!pinned) throw new Error('Client metadata host did not resolve.');

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    // Node's autoSelectFamily/Happy Eyeballs path calls lookup with { all: true }
    // and expects an array of address records. Returning the legacy string form
    // in that case causes "Invalid IP address: undefined" on outbound HTTPS.
    // Preserve the DNS pin while supporting both callback signatures.
    const pinnedLookup = ((
      _host: string,
      lookupOptions: { all?: boolean },
      callback: (...args: [null, string, number] | [null, { address: string; family: number }[]]) => void,
    ) => {
      if (lookupOptions.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    }) as LookupFunction;

    const req = httpsRequest(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'MCP-IO/0.1' },
      lookup: pinnedLookup,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: true,
      timeout: 5_000,
      maxHeaderSize: 16 * 1024,
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Client metadata server returned HTTP ${response.statusCode ?? 0}.`));
        return;
      }
      const contentType = response.headers['content-type'] ?? '';
      if (!/^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(contentType)) {
        response.resume();
        reject(new Error('Client metadata response must use an application/json content type.'));
        return;
      }
      const declaredLength = Number(response.headers['content-length'] ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_METADATA_BYTES) {
        response.destroy(new Error('Client metadata document exceeds the 64 KiB limit.'));
        return;
      }

      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buffer.byteLength;
        if (totalBytes > MAX_METADATA_BYTES) {
          response.destroy(new Error('Client metadata document exceeds the 64 KiB limit.'));
          return;
        }
        chunks.push(buffer);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Client metadata request timed out.')));
    req.on('error', reject);
    req.end();
  });
}

function validateRedirectUri(value: string): void {
  const uri = new URL(value);
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(uri.hostname.toLowerCase());
  if (uri.protocol !== 'https:' && !(uri.protocol === 'http:' && loopback)) {
    throw new Error(`Client redirect URI must use HTTPS, or HTTP on a loopback host: ${value}`);
  }
  if (uri.username || uri.password || uri.hash) {
    throw new Error('Client redirect URIs cannot include credentials or fragments.');
  }
}

export async function resolveClientMetadata(clientId: string): Promise<ClientMetadata> {
  const url = validateClientId(clientId);
  const cached = metadataCache.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.metadata;

  const bytes = await fetchPinnedHttps(url);
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new Error('Client metadata document is not valid JSON.');
  }

  const parsed = clientMetadataSchema.safeParse(json);
  if (!parsed.success) throw new Error('Client metadata document is missing required fields or has invalid values.');
  const metadata = parsed.data;
  if (metadata.client_id !== clientId) throw new Error('The client_id in the metadata document does not exactly match the requested client_id URL.');
  if (metadata.grant_types && !metadata.grant_types.includes('authorization_code')) {
    throw new Error('Client metadata does not permit the authorization_code grant.');
  }
  if (metadata.response_types && !metadata.response_types.includes('code')) {
    throw new Error('Client metadata does not permit the code response type.');
  }
  // Some OAuth CIMD documents (notably ChatGPT's) advertise a preferred
  // private_key_jwt method while also explicitly supporting "none". MCP-IO
  // is a public-client/PKCE server, so accept them only when "none" is listed.
  const supportedAuthMethods = metadata.token_endpoint_auth_methods_supported;
  if (supportedAuthMethods && !supportedAuthMethods.includes('none')) {
    throw new Error('MCP-IO supports public clients using token_endpoint_auth_method=none only.');
  }
  if (metadata.token_endpoint_auth_method && metadata.token_endpoint_auth_method !== 'none' &&
      !supportedAuthMethods?.includes('none')) {
    throw new Error('MCP-IO supports public clients using token_endpoint_auth_method=none only.');
  }
  for (const redirectUri of metadata.redirect_uris) validateRedirectUri(redirectUri);

  metadataCache.set(clientId, { metadata, expiresAt: Date.now() + CACHE_TTL_MS });
  return metadata;
}