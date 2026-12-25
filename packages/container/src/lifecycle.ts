export type CheckStatus = 'ok' | 'fail';

export interface CheckResult {
  status: CheckStatus;
  latencyMs: number;
  /** Present when status is `fail`. Internal detail: log it, do not return it to the public. */
  error?: string;
}

export interface HealthReport {
  /** `down` when a required service fails, `degraded` when only optional ones do. */
  status: 'ok' | 'degraded' | 'down';
  checks: Record<string, CheckResult & { required: boolean }>;
}

/**
 * A long-lived dependency with an explicit lifecycle. Every method is
 * optional: a service with no health check is not reported.
 */
export interface Service {
  name: string;
  /** Required services make the process `down` when their health check fails. Default true. */
  required?: boolean;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  /** Resolves when healthy, rejects with the reason when not. */
  check?(): Promise<void>;
}

export interface LifecycleOptions {
  /** Per-service limit for `stop()`. Default 10 s. */
  stopTimeoutMs?: number;
  /** Per-service limit for `check()`. Default 2 s. */
  checkTimeoutMs?: number;
  onStopError?: (service: string, error: unknown) => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Starts services in registration order and stops them in reverse. If a
 * service fails to start, the ones already started are stopped before the
 * error is rethrown, so a failed boot leaves nothing open.
 */
export class Lifecycle {
  private readonly services: Service[] = [];
  private started: Service[] = [];
  private state: 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' = 'idle';
  private readonly opts: Required<Omit<LifecycleOptions, 'onStopError'>> & Pick<LifecycleOptions, 'onStopError'>;

  constructor(opts: LifecycleOptions = {}) {
    // `??` per field: callers may pass `undefined` explicitly, which must not erase the default.
    this.opts = {
      stopTimeoutMs: opts.stopTimeoutMs ?? 10_000,
      checkTimeoutMs: opts.checkTimeoutMs ?? 2_000,
      onStopError: opts.onStopError,
    };
  }

  add(service: Service): this {
    if (this.state !== 'idle') throw new Error(`Cannot add service "${service.name}" after start`);
    if (this.services.some((s) => s.name === service.name)) {
      throw new Error(`Service "${service.name}" is already registered`);
    }
    this.services.push(service);
    return this;
  }

  get status() {
    return this.state;
  }

  async start(): Promise<void> {
    if (this.state !== 'idle') throw new Error(`Lifecycle already ${this.state}`);
    this.state = 'starting';
    for (const service of this.services) {
      try {
        await service.start?.();
        this.started.push(service);
      } catch (e) {
        await this.stopStarted();
        this.state = 'stopped';
        throw new Error(`Service "${service.name}" failed to start: ${message(e)}`, { cause: e });
      }
    }
    this.state = 'running';
  }

  /** Stops started services in reverse order. Never throws; reports failures to `onStopError`. Safe to call twice. */
  async stop(): Promise<void> {
    if (this.state === 'stopping' || this.state === 'stopped') return;
    this.state = 'stopping';
    await this.stopStarted();
    this.state = 'stopped';
  }

  private async stopStarted(): Promise<void> {
    for (const service of [...this.started].reverse()) {
      if (!service.stop) continue;
      try {
        await withTimeout(service.stop(), this.opts.stopTimeoutMs, `stop ${service.name}`);
      } catch (e) {
        this.opts.onStopError?.(service.name, e);
      }
    }
    this.started = [];
  }

  async health(): Promise<HealthReport> {
    const entries = await Promise.all(
      this.services
        .filter((s) => s.check)
        .map(async (s) => {
          const required = s.required ?? true;
          const startedAt = performance.now();
          try {
            await withTimeout(s.check!(), this.opts.checkTimeoutMs, `check ${s.name}`);
            return [s.name, { status: 'ok' as const, latencyMs: Math.round(performance.now() - startedAt), required }] as const;
          } catch (e) {
            return [
              s.name,
              { status: 'fail' as const, latencyMs: Math.round(performance.now() - startedAt), error: message(e), required },
            ] as const;
          }
        }),
    );
    const checks: HealthReport['checks'] = Object.fromEntries(entries);
    const failed = Object.values(checks).filter((c) => c.status === 'fail');
    const status = failed.some((c) => c.required) ? 'down' : failed.length > 0 ? 'degraded' : 'ok';
    return { status, checks };
  }
}
