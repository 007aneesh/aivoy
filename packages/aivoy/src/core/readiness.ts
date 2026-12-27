import { V2Error } from '../v2/client';

const POLL_MS = 2_000;
/** Say "waking up" only when the wait is long enough to notice. */
const NOTICE_MS = 1_500;
const GIVE_UP_MS = 3 * 60_000;
/** After giving up, requests that were waiting fail too instead of starting the wait over. */
const GAVE_UP_MS = 10_000;
/** Shorter than the 15 idle minutes after which free hosts stop a service. */
const FRESH_MS = 5 * 60_000;

export interface ReadinessOptions {
  /** The console's `/embed/v1/ready`. */
  url: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Knows whether the chat service can answer. Some hosts stop an idle service
 * and need a minute to start it; asking the console wakes it. Requests made
 * through `fetch` wait until it is up and are then sent once.
 */
export class Readiness {
  private readyAt: number | null = null;
  private gaveUpAt: number | null = null;
  private pending: Promise<void> | null = null;
  private isWaking = false;
  private readonly listeners = new Set<() => void>();
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ReadinessOptions) {
    this.doFetch = opts.fetch ?? ((...args) => fetch(...args));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** True while the service is starting. For `useSyncExternalStore`. */
  readonly waking = (): boolean => this.isWaking;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Resolves once the service is up. Rejects after three minutes without it. */
  check(): Promise<void> {
    if (this.readyAt !== null && this.now() - this.readyAt < FRESH_MS) return Promise.resolve();
    if (this.gaveUpAt !== null && this.now() - this.gaveUpAt < GAVE_UP_MS) return Promise.reject(unavailable());
    this.pending ??= this.poll().finally(() => {
      this.pending = null;
      this.setWaking(false);
    });
    return this.pending;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    await abortable(this.check(), init?.signal);
    const res = await this.doFetch(input, init);
    // A gateway error means it went down again: ask before the next request.
    this.readyAt = res.status >= 502 && res.status <= 504 ? null : this.now();
    return res;
  };

  private async poll(): Promise<void> {
    const started = this.now();
    const notice = setTimeout(() => this.setWaking(true), NOTICE_MS);
    try {
      while (await this.isStarting()) {
        this.setWaking(true);
        if (this.now() - started >= GIVE_UP_MS) {
          this.gaveUpAt = this.now();
          throw unavailable();
        }
        await this.sleep(POLL_MS);
      }
      this.readyAt = this.now();
    } finally {
      clearTimeout(notice);
    }
  }

  /** Only a clear "not ready" waits. On any other answer the real request goes ahead and reports its own error. */
  private async isStarting(): Promise<boolean> {
    try {
      const res = await this.doFetch(this.opts.url, { credentials: 'omit', cache: 'no-store' });
      return res.ok && ((await res.json()) as { ready?: unknown }).ready === false;
    } catch {
      return false;
    }
  }

  private setWaking(value: boolean) {
    if (this.isWaking === value) return;
    this.isWaking = value;
    for (const l of this.listeners) l();
  }
}

function unavailable() {
  return new V2Error('unavailable', 'The assistant is not available right now. Please try again in a few minutes.', 503, true);
}

/** `promise`, or a rejection as soon as `signal` aborts. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
