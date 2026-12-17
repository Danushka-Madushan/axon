import { randomUUID } from 'node:crypto';
import type { ApprovalProvider, ApprovalRequest } from 'mcp-io';
import { emitRuntimeLog, type RuntimeLogger } from 'mcp-io';

export interface PendingApprovalSnapshot {
  readonly id: string;
  readonly request: ApprovalRequest;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface PendingApproval extends PendingApprovalSnapshot {
  readonly resolve: (approved: boolean) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Queues owner decisions for the MCP-IO sidebar. A request is approved
 * only once, expires automatically, and is denied when the extension stops.
 */
export class ExtensionApprovalProvider implements ApprovalProvider {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly listeners = new Set<() => void>();
  private closed = false;

  public constructor(
    private readonly timeoutMs = 60_000,
    private readonly maximumPending = 64,
    private readonly runtimeLogger?: RuntimeLogger,
  ) {}

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getPendingApprovals(): readonly PendingApprovalSnapshot[] {
    return [...this.pending.values()]
      .sort((left, right) => left.createdAt - right.createdAt)
      .map(({ id, request, createdAt, expiresAt }) => ({
        id,
        request: {
          ...request,
          paths: [...request.paths],
        },
        createdAt,
        expiresAt,
      }));
  }

  public confirm(request: ApprovalRequest): Promise<boolean> {
    if (this.closed || this.pending.size >= this.maximumPending) {
      emitRuntimeLog(this.runtimeLogger, {
        level: 'warn',
        source: 'approval',
        message: `Permission request rejected: ${request.action} (approval queue unavailable)`,
      });
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolvePromise) => {
      const id = randomUUID();
      const createdAt = Date.now();
      const timer = setTimeout(() => this.finish(id, false, 'expired'), this.timeoutMs);
      timer.unref();
      this.pending.set(id, {
        id,
        request: {
          ...request,
          paths: [...request.paths],
        },
        createdAt,
        expiresAt: createdAt + this.timeoutMs,
        resolve: resolvePromise,
        timer,
      });
      emitRuntimeLog(this.runtimeLogger, {
        level: 'info',
        source: 'approval',
        message: `Permission requested: ${request.action}`,
      });
      this.notify();
    });
  }

  public resolve(id: string, approved: boolean): boolean {
    return this.finish(id, approved, approved ? 'granted' : 'denied');
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.pending.keys()) this.finish(id, false, 'shutdown');
    this.notify();
    this.listeners.clear();
  }

  private finish(id: string, approved: boolean, reason: 'granted' | 'denied' | 'expired' | 'shutdown'): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(approved && !this.closed);
    const level = reason === 'expired' ? 'warn' : 'info';
    const message = reason === 'granted'
      ? `Permission granted: ${item.request.action}`
      : reason === 'expired'
        ? `Permission request expired: ${item.request.action}`
        : reason === 'shutdown'
          ? `Permission denied during shutdown: ${item.request.action}`
          : `Permission denied: ${item.request.action}`;
    emitRuntimeLog(this.runtimeLogger, { level, source: 'approval', message });
    this.notify();
    return true;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}