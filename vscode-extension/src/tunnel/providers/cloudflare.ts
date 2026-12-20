import { createManagedProcess, type ManagedSpawnOptions } from '../process-manager.js';
import type { ManagedProcess, PreparedTunnel, TunnelLogger, TunnelProvider } from '../types.js';
import { validateHttpsOrigin } from '../url-validation.js';

const TRY_CLOUDFLARE_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const DEFAULT_READY_TIMEOUT_MS = 20_000;

export interface CloudflareQuickTunnelOptions {
  readonly executablePath: string;
  readonly readyTimeoutMs?: number;
  readonly logger?: TunnelLogger;
  readonly onDisconnect?: () => void;
  readonly spawnProcess?: (options: ManagedSpawnOptions) => ManagedProcess;
}

export class CloudflareTunnelProvider implements TunnelProvider {
  public readonly id = 'cloudflare' as const;
  private process: ManagedProcess | undefined;
  private localOrigin: string | undefined;
  private readonly spawnProcess: (options: ManagedSpawnOptions) => ManagedProcess;

  public constructor(private readonly options: CloudflareQuickTunnelOptions) {
    this.spawnProcess = options.spawnProcess ?? createManagedProcess;
  }

  public async prepare(localOrigin: string): Promise<PreparedTunnel> {
    if (this.process) throw new Error('The MCP-IO cloudflared process is already running.');
    validateLocalOrigin(localOrigin);
    this.localOrigin = localOrigin;

    const proc = this.spawnProcess({
      executable: this.options.executablePath,
      args: ['tunnel', '--no-autoupdate', '--url', localOrigin],
      env: buildCloudflareEnvironment(process.env),
      logger: (level, message) => {
        const safe = message.replace(/[\r\n\0]/g, ' ').trim();
        if (safe) this.options.logger?.(level, `cloudflared: ${safe.slice(0, 300)}`);
      },
    });
    this.process = proc;
    void proc.exited.then(() => {
      if (this.process !== proc) return;
      this.process = undefined;
      this.localOrigin = undefined;
      this.options.logger?.('error', 'cloudflared Quick Tunnel process exited unexpectedly.');
      this.options.onDisconnect?.();
    });

    try {
      const publicOrigin = await waitForQuickTunnelUrl(proc, this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
      return { publicOrigin, session: { localOrigin } };
    } catch (error) {
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  public async start(_prepared: PreparedTunnel): Promise<void> {
    if (!await this.isConnected()) {
      throw new Error('cloudflared Quick Tunnel exited before becoming ready.');
    }
  }

  public async isConnected(): Promise<boolean> {
    return Boolean(
      this.process
      && this.process.pid
      && this.process.child.exitCode === null
      && this.process.child.signalCode === null,
    );
  }

  public async stop(): Promise<void> {
    const current = this.process;
    this.process = undefined;
    this.localOrigin = undefined;
    if (current) await current.stop();
  }

  public async reconcileLocalOrigin(localOrigin: string): Promise<void> {
    validateLocalOrigin(localOrigin);
    if (this.localOrigin && this.localOrigin !== localOrigin) {
      throw new Error('Restart MCP-IO to apply the new local port to Cloudflare Quick Tunnel.');
    }
  }
}

async function waitForQuickTunnelUrl(proc: ManagedProcess, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const output = proc.output();
    const match = output.match(TRY_CLOUDFLARE_URL);
    if (match) {
      return validateHttpsOrigin(match[0]);
    }
    if (!proc.pid || proc.child.exitCode !== null || proc.child.signalCode !== null) {
      const detail = output.replace(/[\r\n\0]/g, ' ').trim().slice(0, 400);
      throw new Error(`cloudflared exited before creating a Quick Tunnel URL.${detail ? ` ${detail}` : ''}`);
    }
    await delay(250);
  }
  throw new Error('Timed out waiting for cloudflared to return a trycloudflare.com URL.');
}

function validateLocalOrigin(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Cloudflare Quick Tunnel origin must be a loopback HTTP origin with an explicit port.');
  }
}

function buildCloudflareEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
