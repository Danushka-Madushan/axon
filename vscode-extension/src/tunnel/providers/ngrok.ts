import type { Config, Listener, Session } from '@ngrok/ngrok';
import type { PreparedTunnel, TunnelLogger, TunnelProvider } from '../types.js';
import { validateHttpsOrigin } from '../url-validation.js';

export interface NgrokListenerLike {
  url(): string | null;
  close(): Promise<void>;
}

function isReservedDomainConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ERR_NGROK_334|endpoint already online|domain .* already in use/i.test(message);
}

export type NgrokForwardFn = (config: Config) => Promise<NgrokListenerLike>;
export type NgrokSessionConnectFn = (authtoken: string) => Promise<Pick<Session, 'close'>>;

/** Validate an Authtoken without opening a public endpoint. */
export async function validateNgrokAuthtoken(
  authtoken: string,
  connect: NgrokSessionConnectFn = async (token) => {
    const { SessionBuilder } = await import('@ngrok/ngrok');
    return new SessionBuilder().authtoken(token).connect();
  },
): Promise<void> {
  const token = authtoken.trim();
  if (!token) throw new Error('Enter an ngrok Authtoken.');
  let session: Pick<Session, 'close'> | undefined;
  try {
    session = await connect(token);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ngrok could not validate this Authtoken.';
    throw new Error(message.replaceAll(token, '[redacted]').replace(/[\r\n\0]/g, ' ').slice(0, 400));
  }
  await session.close();
}

export interface NgrokProviderOptions {
  readonly authtoken: string;
  readonly reservedDomain?: string;
  readonly logger?: TunnelLogger;
  readonly onDisconnect?: () => void;
  readonly onReconnect?: () => void;
  readonly disconnectGraceMs?: number;
  readonly forward?: NgrokForwardFn;
}

export class NgrokProvider implements TunnelProvider {
  public readonly id = 'ngrok' as const;
  private listener: NgrokListenerLike | undefined;
  private localOrigin: string | undefined;
  private connectionStatus: string | undefined;
  private disconnectedAt: number | undefined;
  private stopping = false;
  private disconnectNotified = false;
  private readonly forwardFn: NgrokForwardFn;

  public constructor(private readonly options: NgrokProviderOptions) {
    if (!options.authtoken.trim()) throw new Error('Save an ngrok Authtoken before starting the tunnel.');
    if (options.reservedDomain?.trim()) normalizeReservedDomain(options.reservedDomain);
    this.forwardFn = options.forward ?? (async (config: Config): Promise<Listener> => {
      const { forward } = await import('@ngrok/ngrok');
      return forward(config);
    });
  }

  public async prepare(localOrigin: string): Promise<PreparedTunnel> {
    if (this.listener) throw new Error('The MCP-IO ngrok tunnel is already running.');
    validateLocalOrigin(localOrigin);
    this.localOrigin = localOrigin;
    this.connectionStatus = undefined;
    this.disconnectedAt = undefined;
    this.stopping = false;
    this.disconnectNotified = false;

    const domain = this.options.reservedDomain?.trim()
      ? new URL(normalizeReservedDomain(this.options.reservedDomain)).host
      : undefined;

    const onStatusChange = (status: string): void => {
      this.connectionStatus = status;
      if (status === 'closed' && !this.stopping && !this.disconnectNotified) {
        this.disconnectedAt = Date.now();
        this.disconnectNotified = true;
        this.options.logger?.('warn', 'ngrok reported that its tunnel connection was lost.');
        this.options.onDisconnect?.();
      } else if (status === 'connected') {
        this.disconnectedAt = undefined;
        this.disconnectNotified = false;
        this.options.onReconnect?.();
      }
    };
    const config: Config = {
      addr: localOrigin,
      authtoken: this.options.authtoken.trim(),
      onStatusChange,
      ...(domain ? { domain } : {}),
    };

    try {
      let listener: NgrokListenerLike;
      try {
        listener = await this.forwardFn(config);
      } catch (domainError) {
        if (!domain || !isReservedDomainConflict(domainError)) throw domainError;
        const reason = domainError instanceof Error ? domainError.message : String(domainError);
        this.options.logger?.('warn', `Could not bind ngrok domain "${domain}". Falling back without domain (${reason.slice(0, 200)}).`);
        listener = await this.forwardFn({
          addr: localOrigin,
          authtoken: this.options.authtoken.trim(),
          onStatusChange,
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
    const reconnectGrace = Math.max(0, this.options.disconnectGraceMs ?? 8_000);
    const reconnecting = this.connectionStatus === 'closed'
      && this.disconnectedAt !== undefined
      && Date.now() - this.disconnectedAt < reconnectGrace;
    return (this.connectionStatus !== 'closed' || reconnecting) && this.listener.url() !== null;
  }

  public async stop(): Promise<void> {
    this.stopping = true;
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
