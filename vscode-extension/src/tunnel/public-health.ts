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
      lastError = describeFetchError(error);
    }
    await delay(options.retryIntervalMs ?? 500);
  }

  throw new Error(`Public HTTPS reachability check timed out for ${publicOrigin}. ${lastError}`);
}

function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return 'The public endpoint could not be reached.';
  const message = error.message.replace(/[\r\n\0]/g, ' ').trim();
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const causeText = typeof code === 'string' && code ? `${code}: ${cause.message}` : cause.message;
    const safeCause = causeText.replace(/[\r\n\0]/g, ' ').trim();
    if (safeCause && !message.includes(safeCause)) {
      return `${message} (${safeCause})`.slice(0, 300);
    }
  }
  return message.slice(0, 300);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
