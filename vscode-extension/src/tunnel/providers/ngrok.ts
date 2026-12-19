import { forward as defaultForward, type Config, type Listener } from '@ngrok/ngrok';
import type { PreparedTunnel, TunnelLogger, TunnelProvider } from '../types.js';
import { validateHttpsOrigin } from '../url-validation.js';

export interface NgrokListenerLike {
  url(): string | null;
  close(): Promise<void>;
}

export type NgrokForwardFn = (config: Config) => Promise<NgrokListenerLike>;

export interface NgrokProviderOptions {
  readonly authtoken: string;
  readonly reservedDomain?: string;
  readonly logger?: TunnelLogger;
  readonly forward?: NgrokForwardFn;
}

export class NgrokProvider implements TunnelProvider {
  public readonly id = 'ngrok' as const;
  private listener: NgrokListenerLike | undefined;
  private localOrigin: string | undefined;
  private readonly forwardFn: NgrokForwardFn;

  public constructor(private readonly options: NgrokProviderOptions) {
    if (!options.authtoken.trim()) throw new Error('Save an ngrok Authtoken before starting the tunnel.');
    if (options.reservedDomain?.trim()) normalizeReservedDomain(options.reservedDomain);
    this.forwardFn = options.forward ?? (async (config: Config): Promise<Listener> => defaultForward(config));
  }

  public async prepare(localOrigin: string): Promise<PreparedTunnel> {
    if (this.listener) throw new Error('The MCP-IO ngrok tunnel is already running.');
    validateLocalOrigin(localOrigin);
    this.localOrigin = localOrigin;

    const domain = this.options.reservedDomain?.trim()
      ? new URL(normalizeReservedDomain(this.options.reservedDomain)).host
      : undefined;

    const config: Config = {
      addr: localOrigin,
      authtoken: this.options.authtoken.trim(),
      ...(domain ? { domain } : {}),
    };

    try {
      let listener: NgrokListenerLike;
      try {
        listener = await this.forwardFn(config);
      } catch (domainError) {
        if (!domain) throw domainError;
        const reason = domainError instanceof Error ? domainError.message : String(domainError);
        this.options.logger?.('warn', `Could not bind ngrok domain "${domain}". Falling back without domain (${reason.slice(0, 200)}).`);
        listener = await this.forwardFn({
          addr: localOrigin,
          authtoken: this.options.authtoken.trim(),
        });
      }
      const rawUrl = listener.url();
      if (!rawUrl) {
        await listener.close().catch(() => undefined);
        throw new Error('ngrok listener opened without a public HTTPS URL.');
      }
      const publicOrigin = validateHttpsOrigin(rawUrl);
      this.listener = listener;
      this.options.logger?.('info', `ngrok tunnel ready at ${publicOrigin}`);
      return { publicOrigin, session: { localOrigin } };
    } catch (error) {
      this.listener = undefined;
      this.localOrigin = undefined;
      throw error;
    }
  }

  public async start(_prepared: PreparedTunnel): Promise<void> {
    if (!await this.isConnected()) {
      throw new Error('ngrok tunnel listener is not active.');
    }
  }

  public async isConnected(): Promise<boolean> {
    if (!this.listener) return false;
    return this.listener.url() !== null;
  }

  public async stop(): Promise<void> {
    const current = this.listener;
    this.listener = undefined;
    this.localOrigin = undefined;
    if (current) await current.close();
  }

  public async reconcileLocalOrigin(localOrigin: string): Promise<void> {
    validateLocalOrigin(localOrigin);
    if (this.localOrigin && this.localOrigin !== localOrigin) {
      throw new Error('Restart MCP-IO to apply the new local port to ngrok.');
    }
  }
}

function normalizeReservedDomain(value: string): string {
  const trimmed = value.trim();
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  return validateHttpsOrigin(candidate);
}

function validateLocalOrigin(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('ngrok target origin must be a loopback HTTP origin with an explicit port.');
  }
}
