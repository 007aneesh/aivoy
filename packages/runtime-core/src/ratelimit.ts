import type { Database } from '@aivoy/db';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';

/**
 * A token bucket: holds up to `perMinute` tokens and refills evenly, so a
 * client may burst up to the limit and then continues at the steady rate.
 */
export interface BucketRule {
  perMinute: number;
}

export interface TakeResult {
  allowed: boolean;
  /** Whole tokens left after this take. */
  remaining: number;
  /** Seconds until one token is available again. 0 when allowed. */
  retryAfterSec: number;
}

/** Atomic token buckets shared by every runtime instance (ADR 0002: Redis or Postgres). */
export interface RateLimiter {
  readonly mode: 'memory' | 'postgres' | 'redis';
  take(bucket: string, rule: BucketRule): Promise<TakeResult>;
  stop(): Promise<void>;
}

function result(allowed: boolean, tokens: number, rule: BucketRule): TakeResult {
  const rate = rule.perMinute / 60;
  return {
    allowed,
    remaining: Math.max(0, Math.floor(tokens)),
    retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) / rate)),
  };
}

/** Single-process buckets for tests and single-instance development. */
export class MemoryRateLimiter implements RateLimiter {
  readonly mode = 'memory' as const;
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async take(bucket: string, rule: BucketRule): Promise<TakeResult> {
    const now = this.now();
    const b = this.buckets.get(bucket) ?? { tokens: rule.perMinute, at: now };
    let tokens = Math.min(rule.perMinute, b.tokens + (Math.max(0, now - b.at) / 60_000) * rule.perMinute);
    const allowed = tokens >= 1;
    if (allowed) tokens -= 1;
    this.buckets.set(bucket, { tokens, at: now });
    return result(allowed, tokens, rule);
  }

  async stop() {}
}

/** One `aivoy_take_token` call (migration 0007) per take, on the unlogged `rate_limit_buckets` table. */
export class PostgresRateLimiter implements RateLimiter {
  readonly mode = 'postgres' as const;
  constructor(private readonly database: Database) {}

  async take(bucket: string, rule: BucketRule): Promise<TakeResult> {
    const rows = await this.database.db.execute<{ allowed: boolean; tokens: number }>(
      sql`select allowed, tokens from aivoy_take_token(${bucket}, ${rule.perMinute}::double precision, ${rule.perMinute / 60}::double precision)`,
    );
    const row = rows[0]!;
    return result(row.allowed, Number(row.tokens), rule);
  }

  async stop() {}
}

/**
 * The same bucket as `aivoy_take_token`, in one Lua call. Uses the Redis
 * server's clock so instances with skewed clocks agree. Keys expire once a
 * bucket would be full again.
 */
const TAKE_SCRIPT = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(b[1]) or cap
local at = tonumber(b[2]) or now
tokens = math.min(cap, tokens + math.max(0, now - at) / 1000 * rate)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 1000) + 1000)
return { allowed, tostring(tokens) }
`;

export class RedisRateLimiter implements RateLimiter {
  readonly mode = 'redis' as const;
  private client: Redis;
  constructor(url: string) {
    this.client = new Redis(url, { maxRetriesPerRequest: 2, connectionName: 'aivoy-ratelimit' });
    this.client.defineCommand('aivoyTake', { numberOfKeys: 1, lua: TAKE_SCRIPT });
  }

  async take(bucket: string, rule: BucketRule): Promise<TakeResult> {
    const [allowed, tokens] = (await (this.client as unknown as { aivoyTake(k: string, cap: number, rate: number): Promise<[number, string]> }).aivoyTake(
      `aivoy:rl:${bucket}`,
      rule.perMinute,
      rule.perMinute / 60,
    )) as [number, string];
    return result(allowed === 1, Number(tokens), rule);
  }

  async stop() {
    await this.client.quit().catch(() => {});
  }
}

export function createRateLimiter(redisUrl: string | null | undefined, database: Database): RateLimiter {
  return redisUrl ? new RedisRateLimiter(redisUrl) : new PostgresRateLimiter(database);
}
