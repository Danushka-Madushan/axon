import type { ChildProcess } from 'node:child_process';
export type TunnelProviderId = 'external' | 'ngrok' | 'cloudflare';
export type TunnelLifecycleState = 'not-configured' | 'cli-missing' | 'needs-authentication' | 'configured' | 'starting' | 'connected' | 'stopping' | 'stopped' | 'failed';
export interface TunnelSnapshot { readonly provider: TunnelProviderId; readonly state: TunnelLifecycleState; readonly publicOrigin: string | null; readonly localOrigin: string; readonly managed: boolean; readonly lastError: string | null; readonly lastConnectedAt: number | null; }
export interface TunnelLogger { (level: 'info' | 'warn' | 'error', message: string): void; }
export interface ManagedProcess { readonly child: ChildProcess; readonly pid: number | undefined; readonly output: () => string; readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>; stop(): Promise<void>; }
export interface PreparedTunnel { readonly publicOrigin: string; readonly session: unknown; }
export interface TunnelProvider { readonly id: Exclude<TunnelProviderId, 'external'>; prepare(localOrigin: string): Promise<PreparedTunnel>; start(prepared: PreparedTunnel): Promise<void>; isConnected(): Promise<boolean>; stop(): Promise<void>; reconcileLocalOrigin(localOrigin: string): Promise<void>; }
export interface ExternalTunnelConfig { readonly publicOrigin: string; }
export interface TunnelManagerOptions { readonly provider: TunnelProvider | null; readonly external: ExternalTunnelConfig; readonly localPort: number; readonly logger?: TunnelLogger; readonly publicHealthCheck?: (publicOrigin: string) => Promise<boolean>; readonly healthFailureThreshold?: number; readonly healthGracePeriodMs?: number; }
export function localTunnelOrigin(port: number): string { if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Tunnel target port must be an integer between 1 and 65535.'); return `http://127.0.0.1:${port}`; }
