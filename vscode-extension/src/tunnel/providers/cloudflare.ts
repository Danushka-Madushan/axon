import { createServer } from 'node:net';
import { createManagedProcess } from '../process-manager.js';
import { validateHostname } from '../url-validation.js';
import type { ManagedProcess, PreparedTunnel, TunnelProvider } from '../types.js';

const API_ORIGIN = 'https://api.cloudflare.com/client/v4';
const OWNERSHIP_PREFIX = 'Managed by MCP-IO tunnel provider';
const DEFAULT_METRICS_HOST = '127.0.0.1';
const DEFAULT_METRICS_PORT = 20241;

interface CloudflareEnvelope<T> {
  readonly success: boolean;
  readonly errors?: readonly { readonly code?: number; readonly message?: string }[];
  readonly result?: T;
  readonly result_info?: { readonly total_pages?: number; readonly page?: number };
}
interface ZoneResult { readonly id: string; readonly name: string; readonly account?: { readonly id?: string }; }
interface TunnelResult { readonly id: string; readonly name: string; readonly account_tag?: string; readonly config_src?: string; }
interface TunnelConfiguration { readonly config?: { readonly ingress?: readonly IngressRule[]; readonly [key: string]: unknown }; }
interface IngressRule { readonly hostname?: string; readonly service?: string; }
type TunnelTokenResult = string;
interface DnsRecord { readonly id: string; readonly name: string; readonly type: string; readonly content: string; readonly proxied: boolean; readonly comment?: string | null; }
interface CloudflareSession { readonly tunnelId: string; readonly hostname: string; readonly publicOrigin: string; readonly localOrigin: string; }
export interface CloudflareMetadata { readonly tunnelId: string; readonly dnsRecordId?: string; }
export interface CloudflareProviderOptions {
  readonly executablePath: string;
  readonly apiToken: string;
  readonly accountId: string;
  readonly zoneId: string;
  readonly hostname: string;
  readonly tunnelName: string;
  readonly tunnelId?: string;
  readonly dnsRecordId?: string;
  readonly saveTunnelToken: (token: string) => Promise<void>;
  readonly getTunnelToken: () => Promise<string | undefined>;
  readonly persistMetadata: (metadata: CloudflareMetadata) => Promise<void>;
  readonly apiOrigin?: string;
  readonly metricsHost?: string;
  readonly metricsPort?: number;
  readonly startupTimeoutMs?: number;
  readonly apiTimeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly processFactory?: typeof createManagedProcess;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class CloudflareTunnelProvider implements TunnelProvider {
  public readonly id = 'cloudflare' as const;
  private readonly fetcher: typeof fetch;
  private readonly apiOrigin: URL;
  private readonly hostname: string;
  private readonly metricsHost: string;
  private metricsPort: number;
  private process: ManagedProcess | undefined;
  private session: CloudflareSession | undefined;
  private tunnelToken: string | undefined;

  public constructor(private readonly options: CloudflareProviderOptions) {
    if (!options.apiToken.trim() || /[\r\n\0]/.test(options.apiToken)) throw new Error('A Cloudflare API token is required as a single-line value.');
    if (!/^[a-f0-9]{32}$/i.test(options.accountId)) throw new Error('Cloudflare Account ID must be a 32-character hexadecimal ID.');
    if (!/^[a-f0-9]{32}$/i.test(options.zoneId)) throw new Error('Cloudflare Zone ID must be a 32-character hexadecimal ID.');
    if (!options.tunnelName.trim() || options.tunnelName.length > 64 || /[\r\n\0]/.test(options.tunnelName)) throw new Error('Tunnel name must contain 1–64 safe characters.');
    this.hostname = validateHostname(options.hostname);
    this.metricsHost = options.metricsHost ?? DEFAULT_METRICS_HOST;
    if (this.metricsHost !== '127.0.0.1' && this.metricsHost !== 'localhost' && this.metricsHost !== '::1') {
      throw new Error('Cloudflare metrics must bind to a loopback address.');
    }
    this.metricsPort = options.metricsPort ?? DEFAULT_METRICS_PORT;
    if (!Number.isInteger(this.metricsPort) || this.metricsPort < 1 || this.metricsPort > 65_535) throw new Error('Metrics port must be between 1 and 65535.');
    this.apiOrigin = new URL(options.apiOrigin ?? API_ORIGIN);
    if (this.apiOrigin.protocol !== 'https:' || this.apiOrigin.username || this.apiOrigin.password || this.apiOrigin.search || this.apiOrigin.hash) throw new Error('Cloudflare API origin must be HTTPS without credentials, query or fragment.');
    if (!this.apiOrigin.pathname.endsWith('/')) this.apiOrigin.pathname += '/';
    this.fetcher = options.fetcher ?? fetch;
  }

  public async validateCredentials(): Promise<void> {
    const zone = await this.get<ZoneResult>(`/zones/${this.options.zoneId}`);
    if (zone.id !== this.options.zoneId || zone.account?.id !== this.options.accountId) {
      throw new Error('The selected Cloudflare Zone ID does not belong to the selected Account ID.');
    }
    const zoneName = validateHostname(zone.name);
    if (this.hostname !== zoneName && !this.hostname.endsWith(`.${zoneName}`)) {
      throw new Error(`Hostname must belong to the selected Cloudflare zone (${zoneName}).`);
    }
  }

  public async prepare(localOrigin: string): Promise<PreparedTunnel> {
    if (this.process) throw new Error('The MCP-IO cloudflared process is already running.');
    validateLocalOrigin(localOrigin);
    await this.validateCredentials();

    const tunnel = this.options.tunnelId
      ? await this.getExistingTunnel(this.options.tunnelId)
      : await this.createTunnel();

    await this.reconcileIngress(tunnel.id, localOrigin);
    const dnsRecord = await this.ensureDnsRecord(tunnel.id);
    await this.options.persistMetadata({ tunnelId: tunnel.id, dnsRecordId: dnsRecord.id });

    const tokenResult = await this.get<TunnelTokenResult>(`/accounts/${this.options.accountId}/cfd_tunnel/${tunnel.id}/token`);
    if (typeof tokenResult !== 'string' || tokenResult.length < 20 || /[\r\n\0]/.test(tokenResult)) throw new Error('Cloudflare returned an invalid connector token.');
    await this.options.saveTunnelToken(tokenResult);
    this.tunnelToken = tokenResult;
    this.session = {
      tunnelId: tunnel.id,
      hostname: this.hostname,
      publicOrigin: `https://${this.hostname}`,
      localOrigin,
    };
    return { publicOrigin: this.session.publicOrigin, session: this.session };
  }

  public async start(prepared: PreparedTunnel): Promise<void> {
    const session = prepared.session as CloudflareSession | null;
    if (!session || session !== this.session) throw new Error('The Cloudflare preparation session is no longer active.');
    if (this.process) throw new Error('The MCP-IO cloudflared process is already running.');
    const token = await this.options.getTunnelToken();
    if (!token || /[\r\n\0]/.test(token)) throw new Error('Cloudflare connector token is missing or invalid. Re-run tunnel provisioning to retrieve it securely.');
    this.tunnelToken = token;
    if (this.options.metricsPort === undefined) this.metricsPort = await findAvailableLoopbackPort(this.metricsHost, DEFAULT_METRICS_PORT, DEFAULT_METRICS_PORT + 4);
    const factory = this.options.processFactory ?? createManagedProcess;
    const env = buildCloudflareEnvironment(this.options.env ?? process.env, token);
    this.process = factory({
      executable: this.options.executablePath,
      args: ['tunnel', '--no-autoupdate', '--metrics', `${this.metricsHost}:${this.metricsPort}`, 'run'],
      env,
      secrets: [token, this.options.apiToken],
      ...(this.options.logger ? { logger: this.options.logger } : {}),
    });
    try {
      await this.waitForConnection();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  public async isConnected(): Promise<boolean> {
    if (!this.process || !this.process.pid || this.process.child.exitCode !== null || this.process.child.signalCode !== null) return false;
    try {
      return await this.readHaConnections() > 0;
    } catch {
      return false;
    }
  }

  public async stop(): Promise<void> {
    const current = this.process;
    this.process = undefined;
    this.tunnelToken = undefined;
    if (current) await current.stop();
  }

  public async reconcileLocalOrigin(localOrigin: string): Promise<void> {
    validateLocalOrigin(localOrigin);
    if (!this.session) throw new Error('Cloudflare tunnel is not prepared.');
    await this.reconcileIngress(this.session.tunnelId, localOrigin);
    this.session = { ...this.session, localOrigin };
  }

  private async createTunnel(): Promise<TunnelResult> {
    const created = await this.post<TunnelResult>(`/accounts/${this.options.accountId}/cfd_tunnel`, {
      name: this.options.tunnelName,
      config_src: 'cloudflare',
    });
    if (!created.id) throw new Error('Cloudflare created a tunnel but did not return its ID.');
    await this.options.persistMetadata({ tunnelId: created.id });
    return this.getExistingTunnel(created.id);
  }

  private async getExistingTunnel(tunnelId: string): Promise<TunnelResult> {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(tunnelId)) throw new Error('Saved Cloudflare tunnel ID is invalid.');
    const tunnel = await this.get<TunnelResult>(`/accounts/${this.options.accountId}/cfd_tunnel/${tunnelId}`);
    if (tunnel.id !== tunnelId || tunnel.account_tag !== this.options.accountId || tunnel.config_src !== 'cloudflare' || tunnel.name !== this.options.tunnelName) {
      throw new Error('Saved tunnel does not match this MCP-IO account, name and remotely-managed configuration. Refusing to modify it.');
    }
    return tunnel;
  }

  private async reconcileIngress(tunnelId: string, localOrigin: string): Promise<void> {
    const path = `/accounts/${this.options.accountId}/cfd_tunnel/${tunnelId}/configurations`;
    const current = await this.get<TunnelConfiguration>(path);
    const ingress = current.config?.ingress ?? [];
    const foreignRules = ingress.filter(rule =>
      (rule.hostname && rule.hostname !== this.hostname) ||
      (!rule.hostname && rule.service !== 'http_status:404'),
    );
    if (foreignRules.length > 0) {
      throw new Error('The selected Cloudflare tunnel contains ingress rules not owned by this MCP-IO hostname. Refusing to replace unrelated routes.');
    }
    await this.put(path, {
      config: {
        ...(current.config ?? {}),
        ingress: [
          { hostname: this.hostname, service: localOrigin },
          { service: 'http_status:404' },
        ],
      },
    });
  }

  private async ensureDnsRecord(tunnelId: string): Promise<DnsRecord> {
    const target = `${tunnelId}.cfargotunnel.com`;
    const url = this.apiUrl(`/zones/${this.options.zoneId}/dns_records`);
    url.searchParams.set('name', this.hostname);
    url.searchParams.set('per_page', '100');
    const records = await this.request<DnsRecord[]>(url.toString(), { method: 'GET' });
    const exact = records.filter(record => record.name.toLowerCase() === this.hostname);
    const ownershipComment = `${OWNERSHIP_PREFIX}: ${tunnelId}`;

    if (this.options.dnsRecordId) {
      const owned = exact.length === 1 ? exact.find(record =>
        record.id === this.options.dnsRecordId &&
        record.type === 'CNAME' &&
        record.comment === ownershipComment,
      ) : undefined;
      if (owned) {
        return this.patch<DnsRecord>(`/zones/${this.options.zoneId}/dns_records/${owned.id}`, {
          type: 'CNAME', name: this.hostname, content: target, proxied: true, comment: ownershipComment,
        });
      }
    }

    if (exact.length > 0) {
      if (exact.length === 1 && exact[0]?.type === 'CNAME' && exact[0].content.toLowerCase().replace(/\.$/, '') === target && exact[0].proxied) {
        return exact[0];
      }
      throw new Error(`DNS conflict: ${this.hostname} already has a record not provably managed by this MCP-IO tunnel. No DNS changes were made. Review existing A, AAAA or CNAME records in Cloudflare DNS, then retry or choose another hostname.`);
    }

    return this.post<DnsRecord>(`/zones/${this.options.zoneId}/dns_records`, {
      type: 'CNAME',
      name: this.hostname,
      content: target,
      proxied: true,
      comment: ownershipComment,
    });
  }

  private async waitForConnection(): Promise<void> {
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 30_000);
    let lastError = 'cloudflared metrics endpoint has not started.';
    while (Date.now() < deadline) {
      if (!this.process || !this.process.pid || this.process.child.exitCode !== null || this.process.child.signalCode !== null) {
        throw new Error(`cloudflared exited before connecting to Cloudflare. ${this.process?.output() ?? ''}`.trim());
      }
      try {
        if (await this.readHaConnections() > 0) return;
        lastError = 'cloudflared is running but has no active HA connections.';
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Could not read cloudflared metrics.';
      }
      await delay(500);
    }
    throw new Error(`Timed out waiting for a Cloudflare Tunnel connection. ${lastError}`);
  }

  private async readHaConnections(): Promise<number> {
    const url = `http://${formatHost(this.metricsHost)}:${this.metricsPort}/metrics`;
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) throw new Error(`cloudflared metrics endpoint returned HTTP ${response.status}.`);
    const metrics = await response.text();
    const match = metrics.match(/^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m);
    if (!match) throw new Error('cloudflared metrics do not contain cloudflared_tunnel_ha_connections.');
    const connections = Number(match[1]);
    if (!Number.isFinite(connections) || connections < 0) throw new Error('cloudflared returned an invalid HA connection metric.');
    return connections;
  }

  private apiUrl(path: string): URL { return /^https:\/\//i.test(path) ? new URL(path) : new URL(path.startsWith('/') ? path.slice(1) : path, this.apiOrigin); }
  private async get<T>(path: string): Promise<T> { return this.request<T>(path, { method: 'GET' }); }
  private async post<T>(path: string, body: unknown): Promise<T> { return this.request<T>(path, { method: 'POST', body: JSON.stringify(body) }); }
  private async put(path: string, body: unknown): Promise<void> { await this.request<unknown>(path, { method: 'PUT', body: JSON.stringify(body) }); }
  private async patch<T>(path: string, body: unknown): Promise<T> { return this.request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }); }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const url = this.apiUrl(path);
    const response = await this.fetcher(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.options.apiToken}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
      signal: AbortSignal.timeout(this.options.apiTimeoutMs ?? 10_000),
    });
    let payload: CloudflareEnvelope<T>;
    try { payload = await response.json() as CloudflareEnvelope<T>; }
    catch { throw new Error(`Cloudflare API returned an unreadable response (HTTP ${response.status}).`); }
    if (!response.ok || payload.success !== true || payload.result === undefined) {
      const message = payload.errors?.map(error => error.message ?? `Cloudflare error ${error.code ?? 'unknown'}`).join('; ') || `HTTP ${response.status}`;
      throw new Error(sanitizeError(message, [this.options.apiToken, this.tunnelToken ?? '']));
    }
    return payload.result;
  }
}

function validateLocalOrigin(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Cloudflare Tunnel origin must be a loopback HTTP origin with an explicit port.');
  }
}
function buildCloudflareEnvironment(source: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (source[key] !== undefined) env[key] = source[key];
  env['TUNNEL_TOKEN'] = token;
  return env;
}
function sanitizeError(message: string, secrets: readonly string[]): string {
  let safe = message;
  for (const secret of secrets) if (secret) safe = safe.split(secret).join('[REDACTED]');
  return safe.replace(/[\r\n\0]/g, ' ').slice(0, 500);
}
function formatHost(host: string): string { return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host; }
function delay(milliseconds: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, milliseconds)); }

export async function findAvailableLoopbackPort(host = DEFAULT_METRICS_HOST, startPort = DEFAULT_METRICS_PORT, endPort = startPort + 20): Promise<number> {
  for (let port = startPort; port <= endPort; port += 1) {
    const available = await new Promise<boolean>(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, host, () => server.close(() => resolve(true)));
    });
    if (available) return port;
  }
  throw new Error('No free loopback port is available for cloudflared metrics.');
}
