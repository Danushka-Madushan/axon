import { validateHttpsOrigin } from './url-validation.js';
import { localTunnelOrigin } from './types.js';
import type { TunnelManagerOptions, TunnelSnapshot, PreparedTunnel } from './types.js';
const DEFAULT_HEALTH_FAILURE_THRESHOLD = 3;
const DEFAULT_HEALTH_GRACE_PERIOD_MS = 30_000;

export class TunnelManager {
  private state: TunnelSnapshot; private prepared: PreparedTunnel | undefined; private operation: Promise<void> | undefined; private consecutiveHealthFailures = 0;
  public constructor(private readonly options: TunnelManagerOptions) {
    const provider = options.provider;
    const externalOrigin = provider ? null : validateHttpsOrigin(options.external.publicOrigin);
    this.state = { provider: provider?.id ?? 'external', state: provider ? 'not-configured' : 'configured', publicOrigin: externalOrigin, localOrigin: localTunnelOrigin(options.localPort), managed: provider !== null, lastError: null, lastConnectedAt: null };
  }
  public getSnapshot(): TunnelSnapshot { return { ...this.state }; }
  public async isProviderConnected(): Promise<boolean> {
    if (!this.options.provider) return true;
    try { return await this.options.provider.isConnected(); } catch { return false; }
  }
  public async refreshHealth(): Promise<TunnelSnapshot> {
    const provider = this.options.provider;
    if (!provider || (this.state.state !== 'connected' && this.state.state !== 'failed')) return this.getSnapshot();
    const threshold = Math.max(1, Math.trunc(this.options.healthFailureThreshold ?? DEFAULT_HEALTH_FAILURE_THRESHOLD));
    await this.serialize(async () => {
      if (this.state.state !== 'connected' && this.state.state !== 'failed') return;
      let providerConnected = false;
      try { providerConnected = await provider.isConnected(); }
      catch (error) { this.recordHealthFailure(provider.id, safeError(error), threshold); return; }

      if (!providerConnected) {
        this.consecutiveHealthFailures = threshold;
        this.state = { ...this.state, state: 'failed', lastError: 'The managed tunnel disconnected unexpectedly.' };
        this.options.logger?.('error', `${provider.id} tunnel provider disconnected.`);
        return;
      }

      const gracePeriod = Math.max(0, this.options.healthGracePeriodMs ?? DEFAULT_HEALTH_GRACE_PERIOD_MS);
      const withinStartupGrace = this.state.lastConnectedAt !== null
        && Date.now() - this.state.lastConnectedAt < gracePeriod;
      if (this.state.publicOrigin && this.options.publicHealthCheck && !withinStartupGrace) {
        try {
          const reachable = await this.options.publicHealthCheck(this.state.publicOrigin);
          if (!reachable) {
            this.recordHealthFailure(provider.id, 'The public HTTPS endpoint is not responding.', threshold);
            return;
          }
        } catch (error) {
          this.recordHealthFailure(provider.id, safeError(error), threshold);
          return;
        }
      }

      const wasConnected = this.state.state === 'connected';
      this.consecutiveHealthFailures = 0;
      this.state = { ...this.state, state: 'connected', lastError: null, lastConnectedAt: wasConnected ? this.state.lastConnectedAt : Date.now() };
    });
    return this.getSnapshot();
  }
  private recordHealthFailure(providerId: TunnelSnapshot['provider'], message: string, threshold: number): void {
    this.consecutiveHealthFailures += 1;
    if (this.state.state === 'connected' && this.consecutiveHealthFailures < threshold) {
      this.options.logger?.('warn', `${providerId} tunnel health check failed (${this.consecutiveHealthFailures}/${threshold}): ${message}`);
      return;
    }
    this.state = { ...this.state, state: 'failed', lastError: this.state.lastError ?? message };
  }
  public async prepare(): Promise<string> {
    if (!this.options.provider) { this.state = { ...this.state, state: 'configured' }; return this.state.publicOrigin ?? validateHttpsOrigin(this.options.external.publicOrigin); }
    return this.serialize(async () => {
      this.consecutiveHealthFailures = 0;
      this.state = { ...this.state, state: 'starting', lastError: null };
      try { this.prepared = await this.options.provider!.prepare(this.state.localOrigin); const origin = validateHttpsOrigin(this.prepared.publicOrigin); this.state = { ...this.state, publicOrigin: origin, state: 'configured' }; return origin; }
      catch (error) { this.state = { ...this.state, state: 'failed', lastError: safeError(error) }; await this.options.provider!.stop().catch(() => undefined); throw error; }
    });
  }
  public async start(): Promise<void> {
    const provider = this.options.provider; if (!provider) return; if (!this.prepared) throw new Error('Prepare the tunnel provider before starting its connector.');
    await this.serialize(async () => {
      this.consecutiveHealthFailures = 0;
      this.state = { ...this.state, state: 'starting', lastError: null };
      try { await provider.start(this.prepared!); if (!await provider.isConnected()) throw new Error('Tunnel process started but provider health check is not connected.'); this.state = { ...this.state, state: 'connected', lastConnectedAt: Date.now() }; }
      catch (error) { this.state = { ...this.state, state: 'failed', lastError: safeError(error) }; await provider.stop().catch(() => undefined); throw error; }
    });
  }
  public async stop(): Promise<void> {
    const provider = this.options.provider; if (!provider) return;
    await this.serialize(async () => { this.consecutiveHealthFailures = 0; this.state = { ...this.state, state: 'stopping' }; try { await provider.stop(); this.state = { ...this.state, state: 'stopped' }; } catch (error) { this.state = { ...this.state, state: 'failed', lastError: safeError(error) }; throw error; } });
  }
  public async reconcilePort(port: number): Promise<void> {
    const next = localTunnelOrigin(port); const provider = this.options.provider;
    if (!provider) { this.state = { ...this.state, localOrigin: next }; return; }
    await this.serialize(async () => { const previous = this.state.localOrigin; try { await provider.reconcileLocalOrigin(next); this.state = { ...this.state, localOrigin: next }; } catch (error) { this.state = { ...this.state, lastError: `Could not update tunnel target from ${previous} to ${next}: ${safeError(error)}` }; throw error; } });
  }
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    while (this.operation) await this.operation;
    let release!: () => void; const lock = new Promise<void>(resolve => { release = resolve; }); this.operation = lock;
    try { return await operation(); } finally { this.operation = undefined; release(); }
  }
}
function safeError(error: unknown): string { return (error instanceof Error ? error.message : 'Unknown tunnel provider error.').replace(/[\r\n\0]/g, ' ').slice(0, 500); }
