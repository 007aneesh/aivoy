import { APICallError } from '@ai-sdk/provider';

export type ModelErrorKind =
  | 'rate_limited'
  | 'auth_failed'
  | 'context_overflow'
  | 'content_filtered'
  | 'timeout'
  | 'unavailable'
  | 'bad_request'
  | 'cancelled';

/**
 * A model failure the agent can react to by kind (v2.md §10.2). `message`
 * may contain provider text: log it, never send it to a client.
 */
export class ModelError extends Error {
  override readonly name = 'ModelError';
  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly opts: { status?: number; retryAfterMs?: number; provider?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
  }

  get status() {
    return this.opts.status;
  }
  get retryAfterMs() {
    return this.opts.retryAfterMs;
  }

  /** Worth trying again or on a fallback model. */
  get transient(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'unavailable' || this.kind === 'timeout';
  }
}

const OVERFLOW = /context[_ ]length|maximum context|too many tokens|prompt is too long|context window|input is too long|exceeds the (?:maximum|context)/i;
const FILTERED = /content[_ ]filter|safety|blocked by|responsible ai/i;

function retryAfter(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const ms = lower['retry-after-ms'];
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const s = lower['retry-after'];
  if (s && Number.isFinite(Number(s))) return Number(s) * 1000;
  return undefined;
}

/** Maps anything the AI SDK or fetch throws to a {@link ModelError}. */
export function classifyError(error: unknown, provider?: string): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new ModelError(error.name === 'AbortError' ? 'cancelled' : 'timeout', error.message, { provider, cause: error });
  }
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const text = `${error.message} ${error.responseBody ?? ''}`;
    const base = { status, provider, cause: error };
    if (status === 401 || status === 403) return new ModelError('auth_failed', error.message, base);
    if (status === 429) return new ModelError('rate_limited', error.message, { ...base, retryAfterMs: retryAfter(error.responseHeaders) });
    if (status === 408 || status === 504) return new ModelError('timeout', error.message, base);
    if (OVERFLOW.test(text)) return new ModelError('context_overflow', error.message, base);
    if (FILTERED.test(text) && status !== undefined && status < 500) return new ModelError('content_filtered', error.message, base);
    if (status === undefined || status >= 500 || error.isRetryable) return new ModelError('unavailable', error.message, base);
    return new ModelError('bad_request', error.message, base);
  }
  const message = error instanceof Error ? error.message : String(error);
  // Network failures (fetch failed, ECONNRESET, DNS) carry no status.
  return new ModelError('unavailable', message, { provider, cause: error });
}
