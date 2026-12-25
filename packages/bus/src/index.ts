import type { Database } from '@aivoy/db';
import { Redis } from 'ioredis';

/** Every {@link InvalidationTarget} type. */
export const INVALIDATION_TYPES = ['key', 'org', 'env', 'cred', 'ikey'] as const;

/**
 * What a cached value depends on. The console publishes one when it changes
 * the thing; every runtime instance drops what it cached for it.
 * `ikey` names an environment: its identity signing keys changed.
 */
export type InvalidationTarget = { type: (typeof INVALIDATION_TYPES)[number]; id: string };
const TARGET_TYPES = new Set<InvalidationTarget['type']>(INVALIDATION_TYPES);

/**
 * A wake-up about a run, or an invalidation. `step` says a step up to `seq`
 * was written to `run_steps`; followers read the log from Postgres, which
 * stays the source of truth. `cancel` asks the instance running it to stop.
 */
export type RunMessage = { runId: string; kind: 'step'; seq: number } | { runId: string; kind: 'cancel' };
export type BusMessage = RunMessage | { kind: 'invalidate'; target: InvalidationTarget };

/**
 * Cross-instance notifications (ADR 0002): Postgres `LISTEN/NOTIFY` by
 * default, Redis pub/sub when `REDIS_URL` is set. Messages carry ids only, so
 * Postgres's 8000-byte NOTIFY limit never applies.
 */
export interface EventBus extends InvalidationPublisher {
  readonly mode: 'memory' | 'postgres' | 'redis';
  start(): Promise<void>;
  publish(message: BusMessage): Promise<void>;
  /** Handlers for one run. Returns an unsubscribe function. */
  subscribe(runId: string, handler: (message: RunMessage) => void): () => void;
  /** Handlers for every invalidation. Returns an unsubscribe function. */
  onInvalidate(handler: (target: InvalidationTarget) => void): () => void;
  stop(): Promise<void>;
  /** Throws when the bus cannot deliver. Used by health checks. */
  check(): Promise<void>;
}

/** The console's side of the bus: it only publishes invalidations. */
export interface InvalidationPublisher {
  invalidate(target: InvalidationTarget): Promise<void>;
}

export const BUS_CHANNEL = 'aivoy_runs';

export function encodeMessage(m: BusMessage): string {
  if (m.kind === 'invalidate') return `inv:${m.target.type}:${m.target.id}`;
  return m.kind === 'step' ? `${m.runId}:${m.seq}` : `${m.runId}:cancel`;
}

export function decodeMessage(payload: string): BusMessage | null {
  if (payload.startsWith('inv:')) {
    const [, type, id] = payload.split(':');
    if (!id || !TARGET_TYPES.has(type as InvalidationTarget['type'])) return null;
    return { kind: 'invalidate', target: { type: type as InvalidationTarget['type'], id } };
  }
  const i = payload.lastIndexOf(':');
  if (i <= 0) return null;
  const runId = payload.slice(0, i);
  const rest = payload.slice(i + 1);
  if (rest === 'cancel') return { runId, kind: 'cancel' };
  const seq = Number(rest);
  return Number.isInteger(seq) ? { runId, kind: 'step', seq } : null;
}

function safely<T>(handlers: Iterable<(v: T) => void>, value: T) {
  for (const h of handlers) {
    try {
      h(value);
    } catch {
      // One bad subscriber must not stop delivery to the others.
    }
  }
}

/** Fans a decoded message out to the subscribers of its run, or to invalidation handlers. */
class Subscribers {
  private byRun = new Map<string, Set<(m: RunMessage) => void>>();
  private invalidation = new Set<(t: InvalidationTarget) => void>();

  add(runId: string, handler: (m: RunMessage) => void): () => void {
    let set = this.byRun.get(runId);
    if (!set) this.byRun.set(runId, (set = new Set()));
    set.add(handler);
    return () => {
      set!.delete(handler);
      if (!set!.size) this.byRun.delete(runId);
    };
  }

  addInvalidation(handler: (t: InvalidationTarget) => void): () => void {
    this.invalidation.add(handler);
    return () => this.invalidation.delete(handler);
  }

  dispatch(m: BusMessage) {
    if (m.kind === 'invalidate') safely(this.invalidation, m.target);
    else safely(this.byRun.get(m.runId) ?? [], m);
  }
}

/** Single-process bus for tests and the CLI. */
export class MemoryBus implements EventBus {
  readonly mode = 'memory' as const;
  private subs = new Subscribers();
  async start() {}
  async publish(m: BusMessage) {
    queueMicrotask(() => this.subs.dispatch(m));
  }
  invalidate(target: InvalidationTarget) {
    return this.publish({ kind: 'invalidate', target });
  }
  subscribe(runId: string, handler: (m: RunMessage) => void) {
    return this.subs.add(runId, handler);
  }
  onInvalidate(handler: (t: InvalidationTarget) => void) {
    return this.subs.addInvalidation(handler);
  }
  async stop() {}
  async check() {}
}

/** `LISTEN/NOTIFY` on one dedicated connection per instance. */
export class PostgresBus implements EventBus {
  readonly mode = 'postgres' as const;
  private subs = new Subscribers();
  private unlisten: (() => Promise<void>) | null = null;
  constructor(private readonly database: Database) {}

  async start() {
    this.unlisten = await this.database.listen(BUS_CHANNEL, (payload) => {
      const m = decodeMessage(payload);
      if (m) this.subs.dispatch(m);
    });
  }
  async publish(m: BusMessage) {
    await this.database.notify(BUS_CHANNEL, encodeMessage(m));
  }
  invalidate(target: InvalidationTarget) {
    return this.publish({ kind: 'invalidate', target });
  }
  subscribe(runId: string, handler: (m: RunMessage) => void) {
    return this.subs.add(runId, handler);
  }
  onInvalidate(handler: (t: InvalidationTarget) => void) {
    return this.subs.addInvalidation(handler);
  }
  async stop() {
    await this.unlisten?.();
    this.unlisten = null;
  }
  async check() {
    if (!this.unlisten) throw new Error('not listening');
  }
}

const REDIS_OPTS = { lazyConnect: true, maxRetriesPerRequest: 2, enableOfflineQueue: false };

/** Redis pub/sub: one subscriber connection and one publisher connection per instance. */
export class RedisBus implements EventBus {
  readonly mode = 'redis' as const;
  private subs = new Subscribers();
  private pub: Redis;
  private sub: Redis;
  constructor(url: string) {
    this.pub = new Redis(url, { ...REDIS_OPTS, connectionName: 'aivoy-bus-pub' });
    this.sub = new Redis(url, { ...REDIS_OPTS, connectionName: 'aivoy-bus-sub' });
  }

  async start() {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    this.sub.on('message', (_channel: string, payload: string) => {
      const m = decodeMessage(payload);
      if (m) this.subs.dispatch(m);
    });
    await this.sub.subscribe(BUS_CHANNEL);
  }
  async publish(m: BusMessage) {
    await this.pub.publish(BUS_CHANNEL, encodeMessage(m));
  }
  invalidate(target: InvalidationTarget) {
    return this.publish({ kind: 'invalidate', target });
  }
  subscribe(runId: string, handler: (m: RunMessage) => void) {
    return this.subs.add(runId, handler);
  }
  onInvalidate(handler: (t: InvalidationTarget) => void) {
    return this.subs.addInvalidation(handler);
  }
  async stop() {
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
  async check() {
    if ((await this.pub.ping()) !== 'PONG') throw new Error('redis did not answer PING');
  }
}

/** The bus for this instance's configuration. */
export function createBus(redisUrl: string | null | undefined, database: Database): EventBus {
  return redisUrl ? new RedisBus(redisUrl) : new PostgresBus(database);
}

/**
 * A publish-only client for the console. It publishes on the same channel
 * the runtime listens on, so it must pick the same transport. With Redis it
 * opens one connection on first use; `stop` closes it.
 */
export function createInvalidationPublisher(redisUrl: string | null | undefined, database: Database): InvalidationPublisher & { stop(): Promise<void> } {
  if (!redisUrl) {
    return {
      invalidate: (target) => database.notify(BUS_CHANNEL, encodeMessage({ kind: 'invalidate', target })),
      stop: async () => {},
    };
  }
  let client: Redis | null = null;
  return {
    async invalidate(target) {
      client ??= new Redis(redisUrl, { maxRetriesPerRequest: 2, connectionName: 'aivoy-console-pub' });
      await client.publish(BUS_CHANNEL, encodeMessage({ kind: 'invalidate', target }));
    },
    async stop() {
      await client?.quit().catch(() => {});
      client = null;
    },
  };
}
