import { validateHttpsOrigin } from './url-validation.js';

export interface PublicHealthOptions {
  readonly timeoutMs?: number;
  readonly retryIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly fetcher?: typeof fetch;
}

export async function waitForPublicOrigin(origin: string, options: PublicHealthOptions = {}): Promise<number> {
  const publicOrigin = validateHttpsOrigin(origin);
  const fetcher = options.fetcher ?? fetch;
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let lastError = 'The public endpoint has not responded yet.';

  while (Date.now() < deadline) {
    try {
      const response = await fetcher(publicOrigin, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(options.requestTimeoutMs ?? 3_000),
      });
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      if (status < 500) return status;
      lastError = `The public endpoint returned HTTP ${status}.`;
    } catch (error) {
      lastError = error instanceof Error ? error.message.replace(/[\r\n\0]/g, ' ').slice(0, 300) : 'The public endpoint could not be reached.';
    }
    await delay(options.retryIntervalMs ?? 500);
  }

  throw new Error(`Public HTTPS reachability check timed out for ${publicOrigin}. ${lastError}`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
