import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export interface ApprovalRequest {
  readonly action: string;
  readonly summary: string;
  readonly paths: readonly string[];
  readonly undoable: boolean;
  readonly warning?: string;
}

const MAX_PENDING_APPROVALS = 64;

interface PendingApproval {
  readonly id: string;
  readonly request: ApprovalRequest;
  readonly createdAt: number;
  readonly resolve: (approved: boolean) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Uses the terminal when available and otherwise waits for an explicit
 * decision on LocalBridge's loopback-only approval page. The HTTP layer must
 * enforce loopback Host/Origin checks before exposing this broker's methods.
 */
export class LocalApprovalBroker implements ApprovalProvider {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly csrfToken = randomBytes(32).toString('base64url');
  private readonly terminal = new TerminalApprovalProvider();

  public constructor(
    private readonly approvalUrl: string,
    private readonly timeoutMs = 60_000,
    private readonly useTerminal = true,
  ) {}

  public async confirm(request: ApprovalRequest): Promise<boolean> {
    if (this.useTerminal && stdin.isTTY && stdout.isTTY) return this.terminal.confirm(request);
    if (this.pending.size >= MAX_PENDING_APPROVALS) return false;

    return new Promise<boolean>((resolve) => {
      const id = randomUUID();
      const timer = setTimeout(() => this.finish(id, false), this.timeoutMs);
      timer.unref();
      this.pending.set(id, {
        id,
        request,
        createdAt: Date.now(),
        resolve,
        timer,
      });
      process.stderr.write(`[LocalBridge] Local approval required. Open ${this.approvalUrl} on this computer.\n`);
    });
  }

  public listPending(): readonly Omit<PendingApproval, 'resolve' | 'timer'>[] {
    return [...this.pending.values()]
      .sort((left, right) => left.createdAt - right.createdAt)
      .map(({ id, request, createdAt }) => ({ id, request, createdAt }));
  }

  public getCsrfToken(): string {
    return this.csrfToken;
  }

  public resolvePending(id: string, approved: boolean, suppliedCsrfToken: string): boolean {
    const expected = Buffer.from(this.csrfToken, 'utf8');
    const supplied = Buffer.from(suppliedCsrfToken, 'utf8');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return false;
    return this.finish(id, approved);
  }

  public close(): void {
    for (const id of this.pending.keys()) this.finish(id, false);
  }

  private finish(id: string, approved: boolean): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(approved);
    return true;
  }
}

export interface ApprovalProvider {
  confirm(request: ApprovalRequest): Promise<boolean>;
}

export interface ApprovalGrant {
  consume(expectedFingerprint: string): void;
}

export interface ApprovalServiceOptions {
  readonly readOnly: boolean;
  readonly provider?: ApprovalProvider;
}

export class ApprovalDeniedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ApprovalDeniedError';
  }
}

export function approvalFingerprint(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

export class TerminalApprovalProvider implements ApprovalProvider {
  public async confirm(request: ApprovalRequest): Promise<boolean> {
    if (!stdin.isTTY || !stdout.isTTY) {
      return false;
    }

    const readline = createInterface({ input: stdin, output: stdout });
    const details = [
      '',
      `LocalBridge approval required: ${request.action}`,
      request.summary,
      `Paths: ${request.paths.slice(0, 20).join(', ') || '(none)'}${request.paths.length > 20 ? ` (+${request.paths.length - 20} more)` : ''}`,
      request.undoable ? 'Undo snapshot: available' : 'Undo snapshot: unavailable',
      ...(request.warning ? [`Warning: ${request.warning}`] : []),
      'Approve this exact operation? Type "yes" to approve (default: no).',
    ].join('\n');

    try {
      const response = await Promise.race([
        readline.question(`${details}\n> `),
        new Promise<string>((_, reject) => {
          const timeout = setTimeout(() => reject(new Error('Approval timed out.')), 60_000);
          timeout.unref();
        }),
      ]);
      return response.trim().toLowerCase() === 'yes';
    } catch {
      return false;
    } finally {
      readline.close();
    }
  }
}

export class ApprovalService {
  private readonly provider: ApprovalProvider;

  public constructor(private readonly options: ApprovalServiceOptions) {
    this.provider = options.provider ?? new TerminalApprovalProvider();
  }

  public async request(request: ApprovalRequest, fingerprint: string): Promise<ApprovalGrant> {
    if (this.options.readOnly) {
      throw new ApprovalDeniedError('Workspace mutations are disabled because LocalBridge is in read-only mode.');
    }

    const approved = await this.provider.confirm(request);
    if (!approved) {
      throw new ApprovalDeniedError('The local owner did not approve this operation. No changes were made.');
    }

    const grantId = randomUUID();
    let consumed = false;
    return {
      consume(expectedFingerprint: string): void {
        if (consumed || expectedFingerprint !== fingerprint || grantId.length === 0) {
          throw new ApprovalDeniedError('The approval grant is invalid, expired or has already been used.');
        }
        consumed = true;
      },
    };
  }
}