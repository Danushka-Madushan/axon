import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createManagedProcess } from '../process-manager.js';
import { validateHttpsOrigin } from '../url-validation.js';
import type { ManagedProcess, PreparedTunnel, TunnelProvider } from '../types.js';

const DEFAULT_AGENT_API_ORIGIN = 'http://127.0.0.1:4040';
const ENDPOINT_NAME = 'mcp-io';

interface NgrokEndpoint {
  readonly name?: unknown;
  readonly url?: unknown;
  readonly upstream?: { readonly url?: unknown };
}
interface NgrokEndpointList { readonly endpoints?: unknown; }
export interface NgrokProviderOptions {
  readonly executablePath: string;
  readonly authtoken: string;
  readonly configPath: string;
  readonly reservedDomain?: string;
  readonly agentApiOrigin?: string;
  readonly startupTimeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly processFactory?: typeof createManagedProcess;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface NgrokSession {
  readonly localOrigin: string;
  readonly publicOrigin: string;
}

export class NgrokProvider implements TunnelProvider {
  public readonly id = 'ngrok' as const;
  private process: ManagedProcess | undefined;
  private session: NgrokSession | undefined;
  private readonly fetcher: typeof fetch;
  private readonly agentApiUrl: URL;

  public constructor(private readonly options: NgrokProviderOptions) {
    if (!options.authtoken.trim()) throw new Error('An ngrok authtoken is required.');
    this.fetcher = options.fetcher ?? fetch;
    const apiOrigin = new URL(options.agentApiOrigin ?? DEFAULT_AGENT_API_ORIGIN);
    if (apiOrigin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(apiOrigin.hostname) || apiOrigin.username || apiOrigin.password) {
      throw new Error('The ngrok Agent API must use an HTTP loopback address.');
    }
    this.agentApiUrl = new URL('/api/endpoints', apiOrigin);
    if (options.reservedDomain?.trim()) validateHttpsOrigin(options.reservedDomain);
  }

  public async prepare(localOrigin: string): Promise<PreparedTunnel> {
    if (this.process) throw new Error('The MCP-IO ngrok process is already running.');
    const localUrl = new URL(localOrigin);
    if (localUrl.protocol !== 'http:' || localUrl.hostname !== '127.0.0.1' || localUrl.pathname !== '/' || localUrl.search || localUrl.hash) {
      throw new Error('ngrok must forward to an MCP-IO loopback HTTP origin.');
    }
    const reservedDomain = this.options.reservedDomain?.trim();
    const publicOrigin = reservedDomain ? validateHttpsOrigin(reservedDomain) : undefined;
    await mkdir(dirname(this.options.configPath), { recursive: true });
    await writeFile(this.options.configPath, `version: 3\nagent:\n  web_addr: ${this.agentApiUrl.host}\n`, { encoding: 'utf8', mode: 0o600 });

    const env = buildNgrokEnvironment(this.options.env ?? process.env, this.options.authtoken);
    const factory = this.options.processFactory ?? createManagedProcess;
    this.process = factory({
      executable: this.options.executablePath,
      args: [
        'http',
        localOrigin,
        '--name', ENDPOINT_NAME,
        ...(publicOrigin ? ['--url', publicOrigin] : []),
        '--config', this.options.configPath,
      ],
      env,
      secrets: [this.options.authtoken],
      ...(this.options.logger ? { logger: this.options.logger } : {}),
    });

    try {
      const endpoint = await this.waitForEndpoint(localOrigin, publicOrigin);
      this.session = { localOrigin, publicOrigin: endpoint };
      return { publicOrigin: endpoint, session: this.session };
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  public async start(prepared: PreparedTunnel): Promise<void> {
    const session = prepared.session as NgrokSession | null;
    if (!session || session !== this.session) throw new Error('The ngrok preparation session is no longer active.');
    if (!this.process || !this.process.pid || this.process.child.exitCode !== null || this.process.child.signalCode !== null) {
      throw new Error('The ngrok agent process is not running.');
    }
    await this.assertOriginReachable(session.localOrigin, 'local MCP-IO listener');
  }

  public async isConnected(): Promise<boolean> {
    if (!this.process || this.process.child.exitCode !== null || this.process.child.signalCode !== null || !this.session) return false;
    try {
      const endpoints = await this.readEndpoints();
      const endpoint = findMcpIoEndpoint(endpoints, this.session.localOrigin);
      if (!endpoint || endpoint.url !== this.session.publicOrigin) return false;
      await this.assertOriginReachable(this.session.localOrigin, 'local MCP-IO listener');
      return true;
    } catch {
      return false;
    }
  }

  public async stop(): Promise<void> {
    const current = this.process;
    this.process = undefined;
    this.session = undefined;
    if (current) await current.stop();
  }

  public async reconcileLocalOrigin(localOrigin: string): Promise<void> {
    if (!this.session) throw new Error('ngrok is not prepared.');
    const parsed = new URL(localOrigin);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/') {
      throw new Error('ngrok forwarding target must be a loopback HTTP origin.');
    }
    const current = this.session;
    const endpoint = await this.updateEndpoint(parsed.port);
    this.session = { localOrigin, publicOrigin: endpoint };
    if (endpoint !== current.publicOrigin) throw new Error('ngrok returned a different public origin while updating the forwarding target.');
  }

  private async waitForEndpoint(localOrigin: string, expectedOrigin?: string): Promise<string> {
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 20_000);
    let lastError = 'The ngrok endpoint has not appeared yet.';
    while (Date.now() < deadline) {
      if (!this.process || !this.process.pid || this.process.child.exitCode !== null || this.process.child.signalCode !== null) {
        throw new Error(`ngrok exited before its endpoint became ready. ${this.process?.output() ?? ''}`.trim());
      }
      try {
        const endpoints = await this.readEndpoints();
        const endpoint = findMcpIoEndpoint(endpoints, localOrigin);
        if (endpoint) {
          const origin = validateHttpsOrigin(endpoint.url);
          if (expectedOrigin && origin !== expectedOrigin) throw new Error('The active ngrok endpoint does not match the selected reserved domain.');
          return origin;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Could not query the ngrok Agent API.';
      }
      await delay(250);
    }
    throw new Error(`Timed out waiting for ngrok to establish its endpoint. ${lastError}`);
  }

  private async readEndpoints(): Promise<NgrokEndpoint[]> {
    const response = await this.fetcher(this.agentApiUrl, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) throw new Error(`ngrok Agent API returned HTTP ${response.status}.`);
    const payload = await response.json() as NgrokEndpointList;
    if (!Array.isArray(payload.endpoints)) throw new Error('ngrok Agent API returned an invalid endpoint list.');
    return payload.endpoints as NgrokEndpoint[];
  }

  private async assertOriginReachable(origin: string, label: string): Promise<void> {
    try {
      const response = await this.fetcher(origin, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      if (status >= 500) throw new Error(`The ${label} returned HTTP ${status}.`);
    } catch {
      throw new Error(`The ${label} is not reachable yet.`);
    }
  }

  private async updateEndpoint(port: string): Promise<string> {
    const current = this.session;
    if (!current) throw new Error('ngrok is not prepared.');
    await this.stop();
    const prepared = await this.prepare(`http://127.0.0.1:${port}`);
    if (prepared.publicOrigin !== current.publicOrigin) {
      await this.stop();
      throw new Error('ngrok changed the public origin during port reconciliation. Restart MCP-IO with the new origin before reconnecting clients.');
    }
    return prepared.publicOrigin;
  }
}

function findMcpIoEndpoint(endpoints: readonly NgrokEndpoint[], localOrigin: string): { readonly url: string } | undefined {
  const match = endpoints.find(endpoint =>
    endpoint.name === ENDPOINT_NAME && typeof endpoint.url === 'string' && endpoint.upstream?.url === localOrigin,
  );
  return match && typeof match.url === 'string' ? { url: match.url } : undefined;
}

function buildNgrokEnvironment(source: NodeJS.ProcessEnv, authtoken: string): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (source[key] !== undefined) env[key] = source[key];
  env['NGROK_AUTHTOKEN'] = authtoken;
  return env;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
