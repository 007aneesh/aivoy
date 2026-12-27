/**
 * One suite for every rate limiter adapter (ADR 0002). Memory always runs;
 * Postgres needs TEST_DATABASE_URL and Redis needs TEST_REDIS_URL (CI sets both).
 */
import type { Database } from '@aivoy/db';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryRateLimiter, PostgresRateLimiter, RedisRateLimiter, type RateLimiter } from './ratelimit';
import { freshDatabase, TEST_DATABASE_URL, TEST_REDIS_URL } from './test-support';

describe('memory limiter refill', () => {
  it('refills evenly over the minute and caps at the limit', async () => {
    let now = 0;
    const l = new MemoryRateLimiter(() => now);
    const rule = { perMinute: 6 };
    for (let i = 0; i < 6; i++) expect((await l.take('b', rule)).allowed).toBe(true);
    const denied = await l.take('b', rule);
    expect(denied).toEqual({ allowed: false, remaining: 0, retryAfterSec: 10 });
    now = 10_000; // one token back at 6/min
    expect((await l.take('b', rule)).allowed).toBe(true);
    expect((await l.take('b', rule)).allowed).toBe(false);
    now = 10 * 60_000; // long idle: full again, never more than the limit
    const r = await l.take('b', rule);
    expect(r).toMatchObject({ allowed: true, remaining: 5 });
  });
});

let database: Database | null = null;
const adapters: { name: string; enabled: boolean; make(): Promise<RateLimiter> }[] = [
  { name: 'memory', enabled: true, make: async () => new MemoryRateLimiter() },
  {
    name: 'postgres',
    enabled: !!TEST_DATABASE_URL,
    async make() {
      database ??= (await freshDatabase('ratelimit')).database;
      return new PostgresRateLimiter(database);
    },
  },
  { name: 'redis', enabled: !!TEST_REDIS_URL, make: async () => new RedisRateLimiter(TEST_REDIS_URL!) },
];

afterAll(async () => {
  await database?.close();
});

for (const adapter of adapters) {
  describe.skipIf(!adapter.enabled)(`${adapter.name} limiter`, () => {
    it('allows a burst up to the limit, then refuses with a Retry-After', async () => {
      const l = await adapter.make();
      const bucket = `burst:${crypto.randomUUID()}`;
      const rule = { perMinute: 3 };
      const results = [];
      for (let i = 0; i < 4; i++) results.push(await l.take(bucket, rule));
      expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
      expect(results[2]!.remaining).toBe(0);
      // 3/min refills one token every 20 s.
      expect(results[3]!.retryAfterSec).toBeGreaterThan(15);
      expect(results[3]!.retryAfterSec).toBeLessThanOrEqual(20);
      await l.stop();
    });

    it('keeps buckets apart', async () => {
      const l = await adapter.make();
      const rule = { perMinute: 1 };
      const a = `a:${crypto.randomUUID()}`;
      const b = `b:${crypto.randomUUID()}`;
      expect((await l.take(a, rule)).allowed).toBe(true);
      expect((await l.take(a, rule)).allowed).toBe(false);
      expect((await l.take(b, rule)).allowed).toBe(true);
      await l.stop();
    });

    it('never grants more than the limit to concurrent takes', async () => {
      const l = await adapter.make();
      const bucket = `race:${crypto.randomUUID()}`;
      const results = await Promise.all(Array.from({ length: 25 }, () => l.take(bucket, { perMinute: 10 })));
      expect(results.filter((r) => r.allowed)).toHaveLength(10);
      await l.stop();
    });

    it('refills with time', async () => {
      const l = await adapter.make();
      const bucket = `refill:${crypto.randomUUID()}`;
      // 60/min is one token a second; the burst finishes well inside that second even on Postgres under load.
      const rule = { perMinute: 60 };
      const burst = await Promise.all(Array.from({ length: 60 }, () => l.take(bucket, rule)));
      expect(burst.every((r) => r.allowed)).toBe(true);
      expect((await l.take(bucket, rule)).allowed).toBe(false);
      await new Promise((r) => setTimeout(r, 1_100));
      expect((await l.take(bucket, rule)).allowed).toBe(true);
      await l.stop();
    });
  });
}
