/**
 * One suite for every event bus adapter (ADR 0002). Memory always runs;
 * Postgres needs TEST_DATABASE_URL and Redis needs TEST_REDIS_URL (CI sets both).
 */
import { createDatabase, type Database } from '@aivoy/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInvalidationPublisher, decodeMessage, encodeMessage, MemoryBus, PostgresBus, RedisBus, type BusMessage, type EventBus, type InvalidationTarget, type RunMessage } from './index';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;

async function until(cond: () => boolean, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** LISTEN/NOTIFY needs no tables, so the bus tests use the test server's own database. */
function testDatabase(): Database {
  return createDatabase({ url: TEST_DATABASE_URL!, ssl: 'auto', poolMax: 3 } as Parameters<typeof createDatabase>[0]);
}

describe('bus message encoding', () => {
  it('round-trips step, cancel and invalidation messages', () => {
    const id = crypto.randomUUID();
    const messages: BusMessage[] = [
      { runId: id, kind: 'step', seq: 42 },
      { runId: id, kind: 'cancel' },
      ...(['key', 'org', 'env', 'cred', 'ikey'] as const).map((type) => ({ kind: 'invalidate' as const, target: { type, id } })),
    ];
    for (const m of messages) expect(decodeMessage(encodeMessage(m))).toEqual(m);
    expect(decodeMessage('garbage')).toBeNull();
    expect(decodeMessage(`${id}:x1`)).toBeNull();
    expect(decodeMessage(`inv:nope:${id}`)).toBeNull();
    expect(decodeMessage('inv:key:')).toBeNull();
  });
});

interface Adapter {
  name: string;
  enabled: boolean;
  /** Two buses as two runtime instances would have them. */
  make(): Promise<[EventBus, EventBus]>;
  cleanup?(): Promise<void>;
}

let database: Database | null = null;
const adapters: Adapter[] = [
  {
    name: 'memory',
    enabled: true,
    async make() {
      const bus = new MemoryBus();
      return [bus, bus];
    },
  },
  {
    name: 'postgres',
    enabled: !!TEST_DATABASE_URL,
    async make() {
      database ??= testDatabase();
      return [new PostgresBus(database), new PostgresBus(database)];
    },
    async cleanup() {
      await database?.close();
    },
  },
  {
    name: 'redis',
    enabled: !!TEST_REDIS_URL,
    async make() {
      return [new RedisBus(TEST_REDIS_URL!), new RedisBus(TEST_REDIS_URL!)];
    },
  },
];

for (const adapter of adapters) {
  describe.skipIf(!adapter.enabled)(`${adapter.name} bus`, () => {
    let a: EventBus;
    let b: EventBus;

    beforeAll(async () => {
      [a, b] = await adapter.make();
      await a.start();
      if (b !== a) await b.start();
    });

    afterAll(async () => {
      await a?.stop();
      if (b !== a) await b?.stop();
      await adapter.cleanup?.();
    });

    it('passes its health check', async () => {
      await expect(a.check()).resolves.toBeUndefined();
    });

    it('delivers a message published on one instance to subscribers on the other', async () => {
      const runId = crypto.randomUUID();
      const got: RunMessage[] = [];
      const off = b.subscribe(runId, (m) => got.push(m));
      await a.publish({ runId, kind: 'step', seq: 1 });
      await a.publish({ runId, kind: 'cancel' });
      await until(() => got.length === 2);
      expect(got).toEqual([
        { runId, kind: 'step', seq: 1 },
        { runId, kind: 'cancel' },
      ]);
      off();
    });

    it('delivers only to subscribers of that run, and stops after unsubscribe', async () => {
      const mine = crypto.randomUUID();
      const other = crypto.randomUUID();
      const got: RunMessage[] = [];
      const off = b.subscribe(mine, (m) => got.push(m));
      const offOther = b.subscribe(other, () => {
        throw new Error('a failing subscriber must not break delivery');
      });
      await a.publish({ runId: other, kind: 'step', seq: 1 });
      await a.publish({ runId: mine, kind: 'step', seq: 1 });
      await until(() => got.length === 1);
      off();
      offOther();
      await a.publish({ runId: mine, kind: 'step', seq: 2 });
      // A later message on a fresh subscription proves delivery happened, and the old handler saw none of it.
      const later: RunMessage[] = [];
      const off2 = b.subscribe(mine, (m) => later.push(m));
      await a.publish({ runId: mine, kind: 'step', seq: 3 });
      await until(() => later.some((m) => m.kind === 'step' && m.seq === 3));
      off2();
      expect(got).toEqual([{ runId: mine, kind: 'step', seq: 1 }]);
    });

    it('delivers invalidations to every handler and not to run subscribers', async () => {
      const id = crypto.randomUUID();
      const runSeen: RunMessage[] = [];
      const offRun = b.subscribe(id, (m) => runSeen.push(m));
      const seen: InvalidationTarget[] = [];
      const off = b.onInvalidate((t) => seen.push(t));
      const offBad = b.onInvalidate(() => {
        throw new Error('a failing handler must not break delivery');
      });
      await a.invalidate({ type: 'env', id });
      await until(() => seen.length === 1);
      expect(seen).toEqual([{ type: 'env', id }]);
      expect(runSeen).toEqual([]);
      off();
      offBad();
      offRun();
    });
  });
}

describe.skipIf(!TEST_DATABASE_URL)('console invalidation publisher on Postgres', () => {
  it('reaches a runtime bus listening on Postgres', async () => {
    const db = testDatabase();
    const bus = new PostgresBus(db);
    await bus.start();
    const seen: InvalidationTarget[] = [];
    bus.onInvalidate((t) => seen.push(t));
    const publisher = createInvalidationPublisher(null, db);
    const id = crypto.randomUUID();
    await publisher.invalidate({ type: 'key', id });
    await until(() => seen.length === 1);
    expect(seen).toEqual([{ type: 'key', id }]);
    await publisher.stop();
    await bus.stop();
    await db.close();
  });
});

describe.skipIf(!TEST_REDIS_URL)('console invalidation publisher on Redis', () => {
  it('reaches a runtime bus listening on Redis', async () => {
    const bus = new RedisBus(TEST_REDIS_URL!);
    await bus.start();
    const seen: InvalidationTarget[] = [];
    bus.onInvalidate((t) => seen.push(t));
    const publisher = createInvalidationPublisher(TEST_REDIS_URL, null as unknown as Database);
    const id = crypto.randomUUID();
    await publisher.invalidate({ type: 'cred', id });
    await until(() => seen.length === 1);
    expect(seen).toEqual([{ type: 'cred', id }]);
    await publisher.stop();
    await bus.stop();
  });
});
