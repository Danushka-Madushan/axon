import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import type { ApprovalService } from '../core/approval.js';
import { approvalFingerprint } from '../core/approval.js';
import { resolveWorkspacePath, type Workspace } from '../core/workspace.js';
import {
  assertCommandPolicy,
  commandBaseName,
  resolveExecutable,
  scrubEnvironment,
  terminateProcessTree,
} from './commands.js';

const MAX_ACTIVE_PROCESSES = 8;
const MAX_RETAINED_PROCESSES = 32;
const MAX_STREAM_BYTES = 32 * 1024;
const MAX_INPUT_BYTES = 8 * 1024;
const MAX_HTTP_BODY_BYTES = 16 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 64 * 1024;
const MAX_HTTP_HEADERS = 32;
const MAX_HTTP_HEADER_BYTES = 8 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MAX_HTTP_TIMEOUT_MS = 30_000;

const processIdSchema = z.string().uuid();

export const startProcessInputSchema = z.object({
  command: z.string().trim().min(1).max(64),
  args: z.array(z.string().max(2_000)).max(80).default([]),
  cwd: z.string().trim().default('.'),
});

export const processOutputInputSchema = z.object({
  processId: processIdSchema,
  maxBytes: z.number().int().min(1_024).max(MAX_STREAM_BYTES).default(MAX_STREAM_BYTES),
});

export const sendProcessInputSchema = z.object({
  processId: processIdSchema,
  input: z.string().min(1).max(MAX_INPUT_BYTES),
});

export const stopProcessInputSchema = z.object({
  processId: processIdSchema,
});

export const readTerminalInputSchema = z.object({
  processId: processIdSchema.optional(),
  maxLines: z.number().int().min(1).max(200).default(80),
});

export const readTerminalOutputSchema = z.object({
  processes: z.array(z.object({
    processId: processIdSchema,
    command: z.string(),
    cwd: z.string(),
    status: z.enum(['running', 'exited', 'failed', 'stopped']),
    stdout: z.string(),
    stderr: z.string(),
    stdoutTruncated: z.boolean(),
    stderrTruncated: z.boolean(),
  })),
  processCount: z.number().int().nonnegative(),
  omittedProcessCount: z.number().int().nonnegative(),
});

export const processSummarySchema = z.object({
  processId: processIdSchema,
  pid: z.number().int().positive().nullable(),
  command: z.string(),
  cwd: z.string(),
  status: z.enum(['running', 'exited', 'failed', 'stopped']),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
});

export const processOutputSchema = processSummarySchema.extend({
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  error: z.string().nullable(),
});

export const processListOutputSchema = z.object({
  processes: z.array(processSummarySchema),
  activeCount: z.number().int().nonnegative(),
  maximumActive: z.number().int().positive(),
});

export const localServersOutputSchema = z.object({
  servers: z.array(z.object({
    processId: processIdSchema,
    command: z.string(),
    url: z.string().url(),
    port: z.number().int().min(1).max(65_535),
  })),
});

export const httpRequestInputSchema = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  url: z.string().url().max(2_048),
  headers: z.record(z.string(), z.string().max(4_096)).default({}),
  body: z.string().max(MAX_HTTP_BODY_BYTES).optional(),
  timeoutMs: z.number().int().min(1_000).max(MAX_HTTP_TIMEOUT_MS).optional(),
});

export const httpRequestOutputSchema = z.object({
  url: z.string().url(),
  method: z.string(),
  status: z.number().int(),
  statusText: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  bodyTruncated: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});

interface ProcessContext {
  readonly workspace: Workspace;
  readonly approval: ApprovalService;
  readonly enabled: boolean;
  readonly allowlist: readonly string[];
  readonly denylist: readonly string[];
  readonly maximumTimeoutMs: number;
  readonly serverPort: number;
}

interface ManagedProcess {
  readonly processId: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: Date;
  readonly child: ChildProcess;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  status: 'running' | 'exited' | 'failed' | 'stopped';
  endedAt: Date | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
}

function appendTail(current: Buffer, incoming: Buffer, maximum: number): { value: Buffer; truncated: boolean } {
  if (incoming.byteLength >= maximum) {
    return { value: incoming.subarray(incoming.byteLength - maximum), truncated: true };
  }
  const combined = Buffer.concat([current, incoming]);
  if (combined.byteLength <= maximum) return { value: combined, truncated: false };
  return { value: combined.subarray(combined.byteLength - maximum), truncated: true };
}

function summary(item: ManagedProcess): z.infer<typeof processSummarySchema> {
  return {
    processId: item.processId,
    pid: item.child.pid ?? null,
    command: item.command,
    cwd: item.cwd,
    status: item.status,
    startedAt: item.startedAt.toISOString(),
    endedAt: item.endedAt?.toISOString() ?? null,
    exitCode: item.exitCode,
    signal: item.signal,
  };
}

function readOnlyRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const entries = Object.entries(headers);
  if (entries.length > MAX_HTTP_HEADERS) throw new Error(`At most ${MAX_HTTP_HEADERS} HTTP request headers are allowed.`);
  const output: Record<string, string> = {};
  const seenNames = new Set<string>();
  let totalBytes = 0;
  for (const [name, value] of entries) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`Invalid HTTP header name: ${name}`);
    const normalized = name.toLowerCase();
    if (seenNames.has(normalized)) throw new Error(`Duplicate HTTP header name: ${name}`);
    seenNames.add(normalized);
    if (['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'expect'].includes(normalized)) {
      throw new Error(`The ${name} header is controlled by LocalBridge and cannot be overridden.`);
    }
    if (/[\r\n\0]/.test(value)) throw new Error(`The ${name} header contains a forbidden control character.`);
    totalBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    output[name] = value;
  }
  if (totalBytes > MAX_HTTP_HEADER_BYTES) throw new Error(`Combined HTTP request headers exceed ${MAX_HTTP_HEADER_BYTES} bytes.`);
  return output;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function extractPorts(output: string): number[] {
  const ports = new Set<number>();
  const pattern = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1):(\d{1,5})(?=[:/\s]|$)/gi;
  for (const match of output.matchAll(pattern)) {
    const port = Number(match[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port);
  }
  return [...ports].slice(0, 32);
}

async function isLoopbackPortListening(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolvePromise(false);
    }, 300);
    timer.unref();
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolvePromise(false);
    });
  });
}

async function readBoundedBody(response: Response): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) return { body: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      const available = MAX_HTTP_RESPONSE_BYTES - total;
      if (chunk.byteLength > available) {
        if (available > 0) chunks.push(chunk.subarray(0, available));
        total = MAX_HTTP_RESPONSE_BYTES;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { body: Buffer.concat(chunks, total).toString('utf8'), truncated };
}

export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();
  private closed = false;

  public constructor(private readonly context: ProcessContext) {}

  public async start(input: z.infer<typeof startProcessInputSchema>): Promise<z.infer<typeof processOutputSchema>> {
    this.assertOpen();
    this.assertEnabled();
    const command = commandBaseName(input.command);
    this.assertArguments(input.args);
    assertCommandPolicy(command, input.args, {
      workspace: this.context.workspace,
      approval: this.context.approval,
      enabled: this.context.enabled,
      allowlist: this.context.allowlist,
      denylist: this.context.denylist,
      maximumTimeoutMs: this.context.maximumTimeoutMs,
    });

    const active = [...this.processes.values()].filter((item) => item.status === 'running').length;
    if (active >= MAX_ACTIVE_PROCESSES) throw new Error(`LocalBridge already manages the maximum of ${MAX_ACTIVE_PROCESSES} active processes.`);

    const cwd = await resolveWorkspacePath(this.context.workspace, input.cwd, { operation: 'read', mustExist: true });
    const cwdInfo = await lstat(cwd);
    if (!cwdInfo.isDirectory()) throw new Error('cwd must resolve to a directory inside the configured workspace.');

    const executable = await resolveExecutable(command);
    const fingerprint = approvalFingerprint({ action: 'start_process', command, args: input.args, cwd: input.cwd });
    const display = [command, ...input.args].map((part) => JSON.stringify(part)).join(' ');
    const grant = await this.context.approval.request({
      action: 'start_process',
      summary: `Start ${display} in ${input.cwd} as a managed process.`,
      paths: [input.cwd],
      undoable: false,
      warning: 'The process runs as the LocalBridge operating-system user, inherits a scrubbed environment and can access resources available to that account. It is not an OS sandbox.',
    }, fingerprint);
    grant.consume(fingerprint);
    this.assertOpen();

    // Re-check after owner approval: several start requests may have been
    // waiting for approval concurrently. No await occurs between this check
    // and inserting the new process, so the active-process cap is atomic in
    // the JavaScript event loop.
    const activeAfterApproval = [...this.processes.values()].filter((item) => item.status === 'running').length;
    if (activeAfterApproval >= MAX_ACTIVE_PROCESSES) throw new Error(`LocalBridge already manages the maximum of ${MAX_ACTIVE_PROCESSES} active processes.`);

    this.pruneExited();
    if (this.processes.size >= MAX_RETAINED_PROCESSES) throw new Error('The managed-process history is full. Stop or wait for older processes to expire before starting another.');

    const child = spawn(executable.file, [...executable.argsPrefix, ...input.args], {
      cwd,
      env: scrubEnvironment(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const item: ManagedProcess = {
      processId: randomUUID(),
      command,
      cwd: input.cwd,
      startedAt: new Date(),
      child,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false,
      status: 'running',
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
    };
    this.processes.set(item.processId, item);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const result = appendTail(item.stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_STREAM_BYTES);
      item.stdout = result.value;
      item.stdoutTruncated ||= result.truncated;
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const result = appendTail(item.stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_STREAM_BYTES);
      item.stderr = result.value;
      item.stderrTruncated ||= result.truncated;
    });
    child.once('error', (error) => {
      item.error = error.message;
      item.status = 'failed';
      item.endedAt = new Date();
    });
    child.once('close', (code, signal) => {
      item.exitCode = code;
      item.signal = signal;
      if (item.status === 'running') item.status = code === 0 ? 'exited' : 'failed';
      item.endedAt ??= new Date();
    });

    return this.getOutput(item.processId, MAX_STREAM_BYTES);
  }

  public getOutput(processId: string, maxBytes = MAX_STREAM_BYTES): z.infer<typeof processOutputSchema> {
    this.assertEnabled();
    const item = this.getProcess(processId);
    const limit = Math.min(Math.max(maxBytes, 1_024), MAX_STREAM_BYTES);
    return {
      ...summary(item),
      stdout: item.stdout.subarray(Math.max(0, item.stdout.byteLength - limit)).toString('utf8'),
      stderr: item.stderr.subarray(Math.max(0, item.stderr.byteLength - limit)).toString('utf8'),
      stdoutTruncated: item.stdoutTruncated,
      stderrTruncated: item.stderrTruncated,
      error: item.error,
    };
  }

  public list(): z.infer<typeof processListOutputSchema> {
    this.assertEnabled();
    const processes = [...this.processes.values()]
      .sort((left, right) => right.startedAt.getTime() - left.startedAt.getTime())
      .map(summary);
    return {
      processes,
      activeCount: processes.filter((item) => item.status === 'running').length,
      maximumActive: MAX_ACTIVE_PROCESSES,
    };
  }

  public async sendInput(input: z.infer<typeof sendProcessInputSchema>): Promise<z.infer<typeof processSummarySchema>> {
    this.assertOpen();
    this.assertEnabled();
    const item = this.getProcess(input.processId);
    if (item.status !== 'running' || !item.child.stdin || item.child.stdin.destroyed || !item.child.stdin.writable) {
      throw new Error('This process is not running with writable stdin.');
    }
    if (Buffer.byteLength(input.input, 'utf8') > MAX_INPUT_BYTES || input.input.includes('\0')) {
      throw new Error(`Process input must be valid text no larger than ${MAX_INPUT_BYTES} bytes.`);
    }
    const fingerprint = approvalFingerprint({
      action: 'send_process_input',
      processId: input.processId,
      inputHash: createHash('sha256').update(input.input).digest('hex'),
    });
    const grant = await this.context.approval.request({
      action: 'send_process_input',
      summary: `Send input to managed process ${input.processId} (${item.command}).\nExact input: ${JSON.stringify(input.input)}`,
      paths: [item.cwd],
      undoable: false,
      warning: 'Process stdin may be interpreted as commands by an interactive shell, REPL or application. Review the exact input before approving.',
    }, fingerprint);
    grant.consume(fingerprint);
    this.assertOpen();
    const current = this.getProcess(input.processId);
    if (current !== item || current.status !== 'running' || !current.child.stdin?.writable) {
      throw new Error('The process stopped while input approval was pending; nothing was sent.');
    }
    await new Promise<void>((resolvePromise, reject) => {
      current.child.stdin?.write(input.input, (error) => error ? reject(error) : resolvePromise());
    });
    return summary(current);
  }

  public async stop(processId: string): Promise<z.infer<typeof processSummarySchema>> {
    this.assertOpen();
    this.assertEnabled();
    const item = this.getProcess(processId);
    if (item.status !== 'running') return summary(item);
    const fingerprint = approvalFingerprint({ action: 'stop_process', processId });
    const grant = await this.context.approval.request({
      action: 'stop_process',
      summary: `Stop managed process ${processId} (${item.command}) in ${item.cwd}.`,
      paths: [item.cwd],
      undoable: false,
    }, fingerprint);
    grant.consume(fingerprint);
    this.assertOpen();
    if (this.getProcess(processId) !== item || item.status !== 'running') {
      throw new Error('The process state changed while stop approval was pending.');
    }
    // Mark first so the child's close event cannot race and classify an
    // intentional stop as an unexpected failure.
    item.status = 'stopped';
    item.endedAt = new Date();
    await terminateProcessTree(item.child as ReturnType<typeof spawn>);
    return summary(item);
  }

  public async listLocalServers(): Promise<z.infer<typeof localServersOutputSchema>> {
    this.assertOpen();
    this.assertEnabled();
    const servers: z.infer<typeof localServersOutputSchema>['servers'] = [];
    for (const item of this.processes.values()) {
      if (item.status !== 'running') continue;
      const combined = `${item.stdout.toString('utf8')}\n${item.stderr.toString('utf8')}`;
      for (const port of extractPorts(combined)) {
        if (port === this.context.serverPort) continue;
        if (await isLoopbackPortListening(port)) {
          servers.push({
            processId: item.processId,
            command: item.command,
            url: `http://127.0.0.1:${port}`,
            port,
          });
        }
      }
    }
    return { servers };
  }

  public async requestLocal(input: z.infer<typeof httpRequestInputSchema>): Promise<z.infer<typeof httpRequestOutputSchema>> {
    this.assertOpen();
    this.assertEnabled();
    const url = new URL(input.url);
    if (url.protocol !== 'http:' || !isLoopbackHostname(url.hostname) || url.username || url.password || url.hash) {
      throw new Error('HTTP requests are limited to plain HTTP loopback URLs without credentials or fragments.');
    }
    // Resolve localhost aliases to an IP literal before fetch so a modified
    // hosts file or DNS resolver cannot redirect a loopback request elsewhere.
    url.hostname = '127.0.0.1';
    if (!url.port) throw new Error('The URL must specify an explicit port discovered from a LocalBridge-managed process.');
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === this.context.serverPort) {
      throw new Error('The requested port is invalid or belongs to LocalBridge itself.');
    }
    const servers = await this.listLocalServers();
    if (!servers.servers.some((server) => server.port === port)) {
      throw new Error('The requested port was not detected as listening from a LocalBridge-managed process. Start the development server through LocalBridge first.');
    }

    const headers = readOnlyRequestHeaders(input.headers);
    if (input.body !== undefined && ['GET', 'HEAD'].includes(input.method)) {
      throw new Error(`${input.method} requests cannot include a body.`);
    }
    const bodyBytes = input.body === undefined ? 0 : Buffer.byteLength(input.body, 'utf8');
    if (bodyBytes > MAX_HTTP_BODY_BYTES) throw new Error(`HTTP request body exceeds ${MAX_HTTP_BODY_BYTES} bytes.`);
    const timeoutMs = input.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const approvalHeaders = JSON.stringify(headers);
    const approvalBody = input.body === undefined ? '(no body)' : JSON.stringify(input.body);
    const fingerprint = approvalFingerprint({
      action: 'http_request',
      method: input.method,
      url: url.toString(),
      headersHash: createHash('sha256').update(JSON.stringify(headers)).digest('hex'),
      bodyHash: input.body === undefined ? null : createHash('sha256').update(input.body).digest('hex'),
      timeoutMs,
    });
    const grant = await this.context.approval.request({
      action: 'http_request',
      summary: `Send ${input.method} request to managed local server ${url.toString()}.\nHeaders: ${approvalHeaders}\nBody: ${approvalBody}`,
      paths: [url.origin],
      undoable: false,
      warning: 'This request is restricted to a port detected from a LocalBridge-managed process. Redirects are not followed.',
    }, fingerprint);
    grant.consume(fingerprint);
    this.assertOpen();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const startedAt = Date.now();
    try {
      const response = await fetch(url, {
        method: input.method,
        headers,
        ...(input.body === undefined ? {} : { body: input.body }),
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error('The local server returned a redirect. LocalBridge never follows redirects.');
      }
      const responseBody = await readBoundedBody(response);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (Object.keys(responseHeaders).length < MAX_HTTP_HEADERS) responseHeaders[name] = value.slice(0, 4_096);
      });
      return {
        url: url.toString(),
        method: input.method,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        body: responseBody.body,
        bodyTruncated: responseBody.truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`The local HTTP request exceeded its ${timeoutMs} ms timeout.`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    const running = [...this.processes.values()].filter((item) => item.status === 'running');
    await Promise.all(running.map(async (item) => {
      item.status = 'stopped';
      item.endedAt = new Date();
      try {
        await terminateProcessTree(item.child as ReturnType<typeof spawn>);
      } catch {
        item.child.kill('SIGKILL');
      }
    }));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The LocalBridge managed-process service is shutting down and cannot accept more operations.');
  }

  private assertEnabled(): void {
    if (!this.context.enabled) throw new Error('Managed processes are disabled. Set ENABLE_EXEC=true and grant workspace:exec to the client.');
  }

  private assertArguments(args: readonly string[]): void {
    if (args.length > 80) throw new Error('A process may have at most 80 arguments.');
    let totalBytes = 0;
    for (const argument of args) {
      if (argument.includes('\0')) throw new Error('Process arguments cannot contain NUL characters.');
      totalBytes += Buffer.byteLength(argument, 'utf8');
    }
    if (totalBytes > 16 * 1024) throw new Error('Combined process arguments exceed 16 KiB.');
  }

  private getProcess(processId: string): ManagedProcess {
    const item = this.processes.get(processId);
    if (!item) throw new Error('Managed process not found. Process IDs are local to this running LocalBridge instance and are cleared on restart.');
    return item;
  }

  private pruneExited(): void {
    if (this.processes.size < MAX_RETAINED_PROCESSES) return;
    for (const [processId, item] of this.processes) {
      if (item.status !== 'running') this.processes.delete(processId);
      if (this.processes.size < MAX_RETAINED_PROCESSES) return;
    }
  }
}

export type ProcessManagerType = ProcessManager;
