import { chmod, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { emitRuntimeLog, type RuntimeLogger } from './runtime-log.js';

const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
const MAX_BACKUPS = 3;

export interface AuditEvent {
  readonly category: 'tool' | 'auth' | 'server';
  readonly action: string;
  readonly outcome: 'success' | 'denied' | 'error';
  readonly durationMs?: number;
  readonly paths?: readonly string[];
  readonly exitCode?: number | null;
  readonly clientHost?: string;
  readonly detail?: string;
}

export function attachToolAudit(server: McpServer, audit: AuditLog, runtimeLogger?: RuntimeLogger): void {
  const mutable = server as unknown as {
    registerTool: (...args: unknown[]) => unknown;
  };
  const original = mutable.registerTool.bind(server);

  mutable.registerTool = (...args: unknown[]): unknown => {
    const [name, config, callback] = args;
    if (typeof name !== 'string' || typeof callback !== 'function') {
      return original(...args);
    }

    const wrapped = async (...callbackArgs: unknown[]): Promise<unknown> => {
      const startedAt = Date.now();
      const input = callbackArgs[0];
      const parameterSummary = formatToolInputForLog(input);
      emitRuntimeLog(runtimeLogger, {
        level: 'info',
        source: 'tool',
        message: `MCP tool invoked: ${name} | parameters: ${parameterSummary}`,
      });
      try {
        const result: unknown = await callback(...callbackArgs);
        const resultRecord = typeof result === 'object' && result !== null
          ? result as Record<string, unknown>
          : {};
        const structured = typeof resultRecord['structuredContent'] === 'object' && resultRecord['structuredContent'] !== null
          ? resultRecord['structuredContent'] as Record<string, unknown>
          : {};
        const outcome = resultRecord['isError'] === true ? 'error' : 'success';
        const durationMs = Date.now() - startedAt;
        await audit.record({
          category: 'tool',
          action: name,
          outcome,
          durationMs,
          paths: auditPathsFromInput(input),
          ...(typeof structured['exitCode'] === 'number' || structured['exitCode'] === null
            ? { exitCode: structured['exitCode'] as number | null }
            : {}),
        }).catch(() => undefined);
        const resultSummary = formatToolInputForLog(structured);
        emitRuntimeLog(runtimeLogger, {
          level: outcome === 'error' ? 'error' : 'info',
          source: 'tool',
          message: `MCP tool ${outcome}: ${name} (${durationMs}ms) | result: ${resultSummary}`,
        });
        return result;
      } catch (error) {
        await audit.record({
          category: 'tool',
          action: name,
          outcome: 'error',
          durationMs: Date.now() - startedAt,
          paths: auditPathsFromInput(input),
        }).catch(() => undefined);
        emitRuntimeLog(runtimeLogger, {
          level: 'error',
          source: 'tool',
          message: `MCP tool failed: ${name} (${Date.now() - startedAt}ms) | parameters: ${parameterSummary}`,
        });
        throw error;
      }
    };

    return original(name, config, wrapped);
  };
}

function redact(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(
      /((?:token|(?:auth|access|refresh|id)[_-]?token)|client[_-]?secret|api[_-]?key|password|passwd|credential|secret|private[_-]?key|cookie|code[_-]?verifier)\s*[=:]\s*[^\s&,;"'\]}]+/gi,
      '$1=[REDACTED]',
    )
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[REDACTED]@')
    .replace(/[\r\n\0]/g, ' ')
    .slice(0, 2_000);
}

const SENSITIVE_INPUT_KEY = /(?:authorization|token|auth.?token|access.?token|refresh.?token|client.?secret|api.?key|password|passwd|credential|secret|private.?key|cookie|code.?verifier)/i;
const TEXT_PAYLOAD_INPUT_KEY = /^(?:content|oldString|newString|patch|diff|text|data|input|body|stdout|stderr|output)$/i;
const SENSITIVE_ARGUMENT_FLAG = /^--?(?:token|auth[-_]?token|access[-_]?token|refresh[-_]?token|password|passwd|secret|api[-_]?key|credential|private[-_]?key)$/i;

function safeToolInputValue(value: unknown, key = ''): unknown {
  if (SENSITIVE_INPUT_KEY.test(key) && !(Array.isArray(value) && /^args(?:WithSecret)?$/i.test(key))) return '[REDACTED]';
  if (typeof value === 'string') {
    if (TEXT_PAYLOAD_INPUT_KEY.test(key)) {
      return `[payload omitted: ${value.length} characters, ${value.split('\n').length} lines]`;
    }
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const previous = value[index - 1];
      if (typeof previous === 'string' && SENSITIVE_ARGUMENT_FLAG.test(previous)) return '[REDACTED]';
      return safeToolInputValue(item);
    });
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
        childKey,
        safeToolInputValue(childValue, childKey),
      ]),
    );
  }
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined) return '[undefined]';
  return value;
}

/** Return useful tool parameters for local diagnostics without logging secrets or file bodies. */
export function formatToolInputForLog(input: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(safeToolInputValue(input)) ?? String(input);
  } catch {
    serialized = '[parameters unavailable: input could not be serialized]';
  }
  const maximum = 6_000;
  return serialized.length > maximum ? `${serialized.slice(0, maximum)}… [truncated]` : serialized;
}
export class AuditLog {
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  public constructor(stateDirectory: string) {
    this.filePath = join(stateDirectory, 'audit.jsonl');
  }

  public async record(event: AuditEvent): Promise<void> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;

    try {
      await this.ensureDirectory();
      await this.rotateIfNeeded();
      const record = {
        timestamp: new Date().toISOString(),
        category: event.category,
        action: redact(event.action),
        outcome: event.outcome,
        ...(event.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(event.durationMs)) }),
        ...(event.paths === undefined ? {} : { paths: event.paths.slice(0, 20).map(redact) }),
        ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        ...(event.clientHost === undefined ? {} : { clientHost: redact(event.clientHost) }),
        ...(event.detail === undefined ? {} : { detail: redact(event.detail) }),
      };
      const handle = await open(this.filePath, 'a', 0o600);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink > 1) throw new Error('The audit log is not a regular single-link file.');
        await handle.chmod(0o600).catch(() => undefined);
        await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
    } finally {
      release();
    }
  }

  private async ensureDirectory(): Promise<void> {
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('The axon audit directory must be a real directory.');
    }
    if (process.platform !== 'win32') await chmod(directory, 0o700);
  }

  private async rotateIfNeeded(): Promise<void> {
    let info;
    try {
      info = await lstat(this.filePath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
      throw new Error('The axon audit path is not a regular single-link file.');
    }
    if (info.size < MAX_AUDIT_BYTES) return;

    const oldest = `${this.filePath}.${MAX_BACKUPS}`;
    await rm(oldest, { force: true });
    for (let index = MAX_BACKUPS - 1; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`;
      const destination = `${this.filePath}.${index + 1}`;
      await rename(source, destination).catch((error: unknown) => {
        if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      });
    }
    await rename(this.filePath, `${this.filePath}.1`);
  }
}

export function auditPathsFromInput(input: unknown): string[] {
  if (typeof input !== 'object' || input === null) return [];
  const record = input as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ['path', 'source', 'destination', 'cwd']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) paths.push(value);
  }
  return [...new Set(paths)].slice(0, 20);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
