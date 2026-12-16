import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export interface ApprovalRequest {
  readonly action: string;
  readonly summary: string;
  readonly paths: readonly string[];
  readonly undoable: boolean;
  readonly warning?: string;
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