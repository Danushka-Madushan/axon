import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { ManagedProcess, TunnelLogger } from './types.js';
export interface ManagedSpawnOptions { readonly executable: string; readonly args: readonly string[]; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly secrets?: readonly string[]; readonly logger?: TunnelLogger; readonly maxOutputBytes?: number; readonly stopTimeoutMs?: number; }
function redact(value: string, secrets: readonly string[]): string { let result = value; for (const secret of secrets) if (secret) result = result.split(secret).join('[REDACTED]'); return result; }
export function createManagedProcess(options: ManagedSpawnOptions): ManagedProcess {
  if (!options.executable || options.executable.includes('\0') || options.args.some(argument => argument.includes('\0'))) throw new Error('Executable and arguments must not contain null bytes.');
  const spawnOptions: SpawnOptions = { ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.env ? { env: { ...options.env } } : {}), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  const child: ChildProcess = spawn(options.executable, [...options.args], spawnOptions);
  const secrets = options.secrets ?? []; const maxBytes = Math.max(1024, options.maxOutputBytes ?? 32 * 1024); let output = ''; let pending = '';
  const append = (chunk: Buffer | string, level: 'info' | 'warn', final = false) => {
    const combined = pending + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk);
    const hold = final ? 0 : Math.max(0, ...secrets.map(secret => secret.length - 1));
    let splitAt = Math.max(0, combined.length - hold);
    for (const secret of secrets) {
      if (!secret) continue;
      const index = combined.lastIndexOf(secret, splitAt - 1);
      if (index >= 0 && index + secret.length > splitAt) splitAt = index;
    }
    const safe = redact(combined.slice(0, splitAt), secrets);
    pending = combined.slice(splitAt);
    output += safe;
    while (Buffer.byteLength(output) > maxBytes) output = output.slice(Math.max(1, Math.floor(output.length / 2)));
    if (safe) options.logger?.(level, safe.trimEnd().slice(0, 4096));
    if (final && pending) { const tail = redact(pending, secrets); pending = ''; output += tail; options.logger?.(level, tail.trimEnd().slice(0, 4096)); }
  };
  child.stdout?.on('data', (chunk: Buffer | string) => append(chunk, 'info')); child.stderr?.on('data', (chunk: Buffer | string) => append(chunk, 'warn'));
  child.once('close', () => { append('', 'info', true); });
  // `exit` can fire before stdout/stderr have been fully drained. Resolve only
  // after `close`, which guarantees the final stream chunks have been handled
  // and the pending secret-redaction buffer has been flushed.
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(resolve => { child.once('close', (code, signal) => resolve({ code, signal })); child.once('error', () => resolve({ code: null, signal: null })); });
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
      const timeout = options.stopTimeoutMs ?? 3000; const exitedEvent = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const forced = await Promise.race([exitedEvent.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), timeout))]);
      if (forced && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exitedEvent, new Promise<void>(resolve => setTimeout(resolve, 1000))]); }
    })();
    return stopPromise;
  };
  return { child, get pid() { return child.pid; }, output: () => output, exited, stop };
}
