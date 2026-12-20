/**
 * One suite for every event bus adapter (ADR 0002). Memory always runs;
 * Postgres needs TEST_DATABASE_URL and Redis needs TEST_REDIS_URL (CI sets both).
 */
import type { Database } from '@aivoy/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeMessage, encodeMessage, MemoryBus, PostgresBus, RedisBus, type BusMessage, type EventBus } from './bus';
import { freshDatabase, TEST_DATABASE_URL, TEST_REDIS_URL, until } from './test-support';

describe('bus message encoding', () => {
  it('round-trips step and cancel messages', () => {
    const id = crypto.randomUUID();
    for (const m of [{ runId: id, kind: 'step', seq: 42 }, { runId: id, kind: 'cancel' }] as BusMessage[]) {
      expect(decodeMessage(encodeMessage(m))).toEqual(m);
    }
    expect(decodeMessage('garbage')).toBeNull();
    expect(decodeMessage(`${id}:x1`)).toBeNull();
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
      database ??= (await freshDatabase('bus')).database;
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
      const got: BusMessage[] = [];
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
      const got: BusMessage[] = [];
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
      const later: BusMessage[] = [];
      const off2 = b.subscribe(mine, (m) => later.push(m));
      await a.publish({ runId: mine, kind: 'step', seq: 3 });
      await until(() => later.some((m) => m.kind === 'step' && m.seq === 3));
      off2();
      expect(got).toEqual([{ runId: mine, kind: 'step', seq: 1 }]);
    });
  });
}
