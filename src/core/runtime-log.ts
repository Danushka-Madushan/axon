export type RuntimeLogLevel = 'info' | 'warn' | 'error';

export type RuntimeLogSource =
  | 'extension'
  | 'server'
  | 'http'
  | 'auth'
  | 'mcp'
  | 'tool'
  | 'approval';

export interface RuntimeLogEvent {
  readonly level: RuntimeLogLevel;
  readonly source: RuntimeLogSource;
  readonly message: string;
}

export type RuntimeLogger = (event: RuntimeLogEvent) => void;

/** Send a bounded, redacted runtime event without allowing logging to affect the request. */
export function emitRuntimeLog(logger: RuntimeLogger | undefined, event: RuntimeLogEvent): void {
  if (!logger) return;

  const message = [...event.message].map((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : character;
  }).join('')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/((?:token|(?:auth|access|refresh|id)[_-]?token)|client[_-]?secret|api[_-]?key|password|passwd|credential|secret|private[_-]?key|cookie|code_verifier)\s*[=:]\s*(?!\[REDACTED\]")[^\s&,;]+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[REDACTED]@')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 8_000);

  try {
    logger({ ...event, message });
  } catch {
    // Diagnostics must never change MCP request or server behavior.
  }
}