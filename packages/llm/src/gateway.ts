import { metrics, SpanStatusCode, trace } from '@opentelemetry/api';
import { lazyMeter } from '@aivoy/observability/metrics';
import { classifyError, ModelError } from './errors';
import { leakGuard } from './plugins';
import { createModel, type ModelFactory } from './providers';
import { modelInfo } from './registry';
import { streamOnce } from './sdk-stream';
import { PROVIDERS, type ModelEvent, type ModelPort, type ModelRef, type ModelRequest } from './types';

export interface GatewayOptions {
  factory?: ModelFactory;
  /** Time allowed until the first event, and between events after that. */
  timeouts?: { firstEventMs: number; idleMs: number };
  /** Retries per model, only before any event has been forwarded. */
  retry?: { attempts: number; baseMs: number; maxMs: number; /** No new attempt starts later than this after the first. */ withinMs?: number };
  /** Opens after `failureThreshold` consecutive outages of one credential, for `openMs`. A rate limit is not an outage. */
  breaker?: { failureThreshold: number; openMs: number };
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called once per model call, for logs. Never receives the API key. */
  onCall?: (record: CallRecord) => void;
}

export interface CallRecord {
  provider: string;
  model: string;
  credentialId: string;
  attempt: number;
  outcome: 'ok' | ModelError['kind'] | 'breaker_open';
  firstEventMs: number | null;
  durationMs: number;
}

const DEFAULTS = {
  timeouts: { firstEventMs: 30_000, idleMs: 30_000 },
  // Waits of 0.5 to 1, 1 to 2 and 2 to 4 seconds: a busy provider rarely recovers within milliseconds.
  retry: { attempts: 3, baseMs: 1_000, maxMs: 8_000, withinMs: 45_000 },
  breaker: { failureThreshold: 5, openMs: 30_000 },
};

const tracer = trace.getTracer('aivoy.llm');
const meter = lazyMeter('aivoy.llm');
const callCounter = meter.createCounter('aivoy.llm.calls', { description: 'Model calls by outcome' });
const firstEventHistogram = meter.createHistogram('aivoy.llm.first_event_ms', { description: 'Time to the first model event', unit: 'ms' });
const breakerCounter = meter.createCounter('aivoy.llm.breaker_opened', { description: 'Circuit breaker openings per credential' });

/**
 * Reports zeros for refused credentials and breaker openings, per provider.
 * An alert on `increase()` misses a count whose first sample is already 1.
 * Call it once telemetry runs: a zero added earlier is lost.
 */
export function announceModelMetrics(): void {
  for (const provider of PROVIDERS) {
    callCounter.add(0, { provider, outcome: 'auth_failed' });
    breakerCounter.add(0, { provider });
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new ModelError('cancelled', 'aborted'));
    }, { once: true });
  });

/** Per-credential circuit breaker: closed, open for `openMs`, then one trial call. */
export class CircuitBreaker {
  private state = new Map<string, { failures: number; openedAt: number | null; trial: boolean }>();
  constructor(private readonly opts: { failureThreshold: number; openMs: number }, private readonly now: () => number) {}

  /** False while open. After `openMs` lets exactly one trial call through. */
  allow(key: string): boolean {
    const s = this.state.get(key);
    if (!s || s.openedAt === null) return true;
    if (this.now() - s.openedAt < this.opts.openMs) return false;
    if (s.trial) return false;
    s.trial = true;
    return true;
  }

  /** The provider answered, even if only to refuse. */
  success(key: string) {
    this.state.delete(key);
  }

  /** The trial call ended without showing whether the provider works, so the next call may try. */
  release(key: string) {
    const s = this.state.get(key);
    if (s) s.trial = false;
  }

  /** Records a transient failure. Returns true when this failure opened the breaker. */
  failure(key: string): boolean {
    const s = this.state.get(key) ?? { failures: 0, openedAt: null, trial: false };
    s.failures += 1;
    const wasOpen = s.openedAt !== null;
    if (s.trial || s.failures >= this.opts.failureThreshold) {
      s.openedAt = this.now();
      s.trial = false;
    }
    this.state.set(key, s);
    return !wasOpen && s.openedAt !== null;
  }

  isOpen(key: string): boolean {
    const s = this.state.get(key);
    return !!s && s.openedAt !== null && this.now() - s.openedAt < this.opts.openMs;
  }
}

/** Iterates `source`, failing with a timeout when the next event takes too long. */
async function* withTimeouts<T>(
  source: AsyncGenerator<T>,
  timeouts: { firstEventMs: number; idleMs: number },
  onTimeout: () => void,
): AsyncGenerator<T> {
  let first = true;
  try {
    while (true) {
      const ms = first ? timeouts.firstEventMs : timeouts.idleMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new ModelError('timeout', first ? `no output within ${ms} ms` : `no output for ${ms} ms`));
        }, ms);
      });
      let next: IteratorResult<T>;
      try {
        next = await Promise.race([source.next(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (next.done) return;
      first = false;
      yield next.value;
    }
  } finally {
    // Stops the underlying stream when the consumer stops early or a timeout fires.
    void source.return(undefined).catch(() => {});
  }
}

/**
 * The LLM gateway (v2.md §10.3): one model step with timeouts, retry before
 * the first forwarded event, a fallback chain, a circuit breaker per
 * credential, model-family plugins, tracing and metrics.
 */
export function createGateway(options: GatewayOptions = {}): ModelPort {
  const factory = options.factory ?? createModel;
  const timeouts = options.timeouts ?? DEFAULTS.timeouts;
  const retry = options.retry ?? DEFAULTS.retry;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const breaker = new CircuitBreaker(options.breaker ?? DEFAULTS.breaker, now);

  function attempt(ref: ModelRef, req: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    const run = (systemSuffix: string) =>
      streamOnce(factory, ref, { system: req.system + systemSuffix, messages: req.messages, tools: req.tools, maxOutputTokens: req.maxOutputTokens }, signal);
    const plugins = modelInfo(ref.provider, ref.model).plugins;
    return plugins.includes('tool-call-leak') && req.tools.length ? leakGuard(run) : run('');
  }

  async function* stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    const chain = [req.model, ...(req.fallbacks ?? [])];
    let lastError: ModelError | null = null;

    for (const ref of chain) {
      if (!breaker.allow(ref.credentialId)) {
        options.onCall?.({ provider: ref.provider, model: ref.model, credentialId: ref.credentialId, attempt: 0, outcome: 'breaker_open', firstEventMs: null, durationMs: 0 });
        callCounter.add(1, { provider: ref.provider, outcome: 'breaker_open' });
        lastError = new ModelError('unavailable', `circuit open for credential ${ref.credentialId}`, { provider: ref.provider });
        continue;
      }

      const firstStarted = now();
      for (let n = 0; n <= retry.attempts; n++) {
        const started = now();
        let firstEventMs: number | null = null;
        const controller = new AbortController();
        const onAbort = () => controller.abort(req.signal?.reason);
        req.signal?.addEventListener('abort', onAbort, { once: true });
        if (req.signal?.aborted) controller.abort(req.signal.reason);

        const span = tracer.startSpan('gen_ai.chat', {
          attributes: { 'gen_ai.system': ref.provider, 'gen_ai.request.model': ref.model, 'aivoy.credential_id': ref.credentialId, 'aivoy.attempt': n },
        });
        const record = (outcome: CallRecord['outcome']) => {
          const durationMs = now() - started;
          options.onCall?.({ provider: ref.provider, model: ref.model, credentialId: ref.credentialId, attempt: n, outcome, firstEventMs, durationMs });
          callCounter.add(1, { provider: ref.provider, outcome });
        };

        try {
          for await (const event of withTimeouts(attempt(ref, req, controller.signal), timeouts, () => controller.abort())) {
            if (firstEventMs === null) {
              firstEventMs = now() - started;
              firstEventHistogram.record(firstEventMs, { provider: ref.provider });
            }
            if (event.type === 'usage') {
              span.setAttributes({ 'gen_ai.usage.input_tokens': event.input, 'gen_ai.usage.output_tokens': event.output });
            }
            yield event;
          }
          breaker.success(ref.credentialId);
          record('ok');
          span.end();
          return;
        } catch (e) {
          const error = req.signal?.aborted ? new ModelError('cancelled', 'cancelled by caller', { provider: ref.provider }) : classifyError(e, ref.provider);
          record(error.kind);
          span.recordException(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.kind });
          span.end();
          if (error.kind === 'cancelled') throw error;
          // A rate limit is an answer: opening the breaker for it would refuse every other chat on this credential.
          if (!error.transient || error.kind === 'rate_limited') breaker.success(ref.credentialId);
          else if (breaker.failure(ref.credentialId)) breakerCounter.add(1, { provider: ref.provider });
          // Output already reached the caller, or the failure is not worth repeating.
          if (firstEventMs !== null || !error.transient) throw error;
          lastError = error;
          if (n === retry.attempts || breaker.isOpen(ref.credentialId)) break;
          const backoff = Math.min(retry.maxMs, retry.baseMs * 2 ** n);
          const wait = error.retryAfterMs !== undefined ? Math.min(error.retryAfterMs, 10_000) : Math.floor((backoff / 2) * (1 + random()));
          if (retry.withinMs !== undefined && now() + wait - firstStarted > retry.withinMs) break;
          await sleep(wait, req.signal);
        } finally {
          req.signal?.removeEventListener('abort', onAbort);
          // Covers a cancelled call and a caller that stopped reading: neither reached a verdict above.
          breaker.release(ref.credentialId);
        }
      }
    }
    throw lastError ?? new ModelError('unavailable', 'no model available');
  }

  return { stream };
}
