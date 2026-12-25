import type { Database } from '@aivoy/db';
import { Redis } from 'ioredis';

/**
 * A wake-up about a run. `step` says a step up to `seq` was written to
 * `run_steps`; followers read the log from Postgres, which stays the source of
 * truth. `cancel` asks the instance running it to stop.
 */
export type BusMessage = { runId: string; kind: 'step'; seq: number } | { runId: string; kind: 'cancel' };

/**
 * Cross-instance notifications (ADR 0002): Postgres `LISTEN/NOTIFY` by
 * default, Redis pub/sub when `REDIS_URL` is set. Messages carry ids only, so
 * Postgres's 8000-byte NOTIFY limit never applies.
 */
export interface EventBus {
  readonly mode: 'memory' | 'postgres' | 'redis';
  start(): Promise<void>;
  publish(message: BusMessage): Promise<void>;
  /** Handlers for one run. Returns an unsubscribe function. */
  subscribe(runId: string, handler: (message: BusMessage) => void): () => void;
  stop(): Promise<void>;
  /** Throws when the bus cannot deliver. Used by health checks. */
  check(): Promise<void>;
}

export const BUS_CHANNEL = 'aivoy_runs';

export function encodeMessage(m: BusMessage): string {
  return m.kind === 'step' ? `${m.runId}:${m.seq}` : `${m.runId}:cancel`;
}

export function decodeMessage(payload: string): BusMessage | null {
  const i = payload.lastIndexOf(':');
  if (i <= 0) return null;
  const runId = payload.slice(0, i);
  const rest = payload.slice(i + 1);
  if (rest === 'cancel') return { runId, kind: 'cancel' };
  const seq = Number(rest);
  return Number.isInteger(seq) ? { runId, kind: 'step', seq } : null;
}

/** Fans a decoded message out to the subscribers of its run. */
class Subscribers {
  private byRun = new Map<string, Set<(m: BusMessage) => void>>();

  add(runId: string, handler: (m: BusMessage) => void): () => void {
    let set = this.byRun.get(runId);
    if (!set) this.byRun.set(runId, (set = new Set()));
    set.add(handler);
    return () => {
      set!.delete(handler);
      if (!set!.size) this.byRun.delete(runId);
    };
  }

  dispatch(m: BusMessage) {
    for (const h of this.byRun.get(m.runId) ?? []) {
      try {
        h(m);
      } catch {
        // One bad subscriber must not stop delivery to the others.
      }
    }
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
  subscribe(runId: string, handler: (m: BusMessage) => void) {
    return this.subs.add(runId, handler);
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
  subscribe(runId: string, handler: (m: BusMessage) => void) {
    return this.subs.add(runId, handler);
  }
  async stop() {
    await this.unlisten?.();
    this.unlisten = null;
  }
  async check() {
    if (!this.unlisten) throw new Error('not listening');
  }
}

/** Redis pub/sub: one subscriber connection and one publisher connection per instance. */
export class RedisBus implements EventBus {
  readonly mode = 'redis' as const;
  private subs = new Subscribers();
  private pub: Redis;
  private sub: Redis;
  constructor(url: string) {
    const opts = { lazyConnect: true, maxRetriesPerRequest: 2, enableOfflineQueue: false };
    this.pub = new Redis(url, { ...opts, connectionName: 'aivoy-bus-pub' });
    this.sub = new Redis(url, { ...opts, connectionName: 'aivoy-bus-sub' });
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
  subscribe(runId: string, handler: (m: BusMessage) => void) {
    return this.subs.add(runId, handler);
  }
  async stop() {
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
  async check() {
    if ((await this.pub.ping()) !== 'PONG') throw new Error('redis did not answer PING');
  }
}
