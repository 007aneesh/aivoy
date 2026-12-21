import { schema, type Db } from '@aivoy/db';
import type { ErrorCode } from '@aivoy/protocol';
import { lazyMeter } from '@aivoy/observability/metrics';
import { and, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import { TtlCache } from './cache';
import { RuntimeError, type KeyContext } from './context';
import type { RateLimiter } from './ratelimit';
import { ACTIVE_STATUSES } from './store';

const rejected = lazyMeter('aivoy.runtime').createCounter('aivoy.ratelimit.rejected', { description: 'Requests refused by a limit, by scope' });

/** Instance defaults (`runtime.limits` in `@aivoy/config`). */
export interface LimitDefaults {
  ipPerMinute: number;
  sessionPerMinute: number;
  messagesPerSession: number;
  keySessionsPerMinute: number;
  keyPerMinute: number;
  orgPerMinute: number;
  orgConcurrentRuns: number;
}

export type LimitError = RuntimeError & { retryAfterSec: number; scope: string };

export interface LimitCheck {
  /** v1 compatibility headers for the key's monthly cap. */
  headers: Record<string, string>;
  error: LimitError | null;
}

/** The limits that apply to a key: its own override, then its organization's, then the instance default. */
export function effectiveLimits(key: KeyContext, d: LimitDefaults) {
  return {
    keySessionsPerMinute: key.key.sessionsPerMinute ?? d.keySessionsPerMinute,
    keyPerMinute: key.key.messagesPerMinute ?? d.keyPerMinute,
    messagesPerSession: key.key.messagesPerSession ?? d.messagesPerSession,
    orgPerMinute: key.limits?.messagesPerMinute ?? d.orgPerMinute,
    orgConcurrentRuns: key.limits?.concurrentRuns ?? d.orgConcurrentRuns,
    keyMonthlyMessages: key.key.monthlyMessageCap,
    keyDailyTokens: key.key.dailyTokenCap,
    orgMonthlyMessages: key.limits?.monthlyMessageCap ?? null,
    orgDailyTokens: key.limits?.dailyTokenBudget ?? null,
  };
}

/**
 * Admission for sessions and messages (docs/architecture/m3-plan.md, M3b):
 * token buckets per IP, session, key and organization; concurrent runs per
 * organization; monthly message and daily token caps per key and per
 * organization. Each check that passes takes its token, so a request a later
 * check refuses still counts against the earlier buckets, like any
 * multi-bucket limiter.
 */
export class LimitPolicy {
  /** Usage totals change slowly relative to request rate; 5 s of staleness lets a cap overshoot by a few messages at most. */
  private usage = new TtlCache<string, number>('usage', { max: 20_000, ttlMs: 5_000 });

  constructor(
    private readonly opts: { db: Db; limiter: RateLimiter; defaults: LimitDefaults; now?: () => number },
  ) {}

  private get now() {
    return this.opts.now ?? Date.now;
  }

  private refuse(scope: string, code: ErrorCode, message: string, retryAfterSec: number): LimitError {
    rejected.add(1, { scope });
    return Object.assign(new RuntimeError(code, message, 429), { retryAfterSec, scope });
  }

  private async bucket(scope: string, bucket: string, perMinute: number, what: string): Promise<LimitError | null> {
    const r = await this.opts.limiter.take(bucket, { perMinute });
    return r.allowed ? null : this.refuse(scope, 'rate_limited', `Too many ${what}. Try again in ${r.retryAfterSec} s.`, r.retryAfterSec);
  }

  /** Before `POST /v2/session`: the IP bucket and the key's sessions-per-minute bucket. */
  async checkSession(key: KeyContext, ip: string | null): Promise<LimitError | null> {
    const l = effectiveLimits(key, this.opts.defaults);
    if (ip) {
      const e = await this.bucket('ip', `ip:${ip}`, this.opts.defaults.ipPerMinute, 'requests from this address');
      if (e) return e;
    }
    return this.bucket('key_sessions', `key:${key.key.id}:ses`, l.keySessionsPerMinute, 'new chats for this key');
  }

  /** Before a message starts a run (v1 or v2). `sessionId` is null for v1. */
  async checkMessage(key: KeyContext, scope: { ip: string | null; sessionId: string | null }): Promise<LimitCheck> {
    const l = effectiveLimits(key, this.opts.defaults);
    const [keyMonthly, keyDaily, orgMonthly, orgDaily] = await Promise.all([
      this.monthlyMessages(`k:${key.key.id}`, l.keyMonthlyMessages, eq(schema.usageEvents.keyId, key.key.id)),
      this.dailyTokens(`k:${key.key.id}`, l.keyDailyTokens, eq(schema.usageEvents.keyId, key.key.id)),
      this.monthlyMessages(`o:${key.organization.id}`, l.orgMonthlyMessages, eq(schema.usageEvents.organizationId, key.organization.id)),
      this.dailyTokens(`o:${key.organization.id}`, l.orgDailyTokens, eq(schema.usageEvents.organizationId, key.organization.id)),
    ]);
    const nowSec = Math.floor(this.now() / 1000);
    const monthReset = Math.floor(startOfNextMonthUtc(this.now()) / 1000);
    const dayReset = Math.floor(startOfNextDayUtc(this.now()) / 1000);
    const headers = {
      'X-RateLimit-Limit': l.keyMonthlyMessages?.toString() ?? 'unlimited',
      'X-RateLimit-Remaining': l.keyMonthlyMessages == null ? 'unlimited' : Math.max(0, l.keyMonthlyMessages - keyMonthly).toString(),
      'X-RateLimit-Reset': monthReset.toString(),
    };
    const until = (reset: number) => Math.max(1, reset - nowSec);
    const resetText = (reset: number) => new Date(reset * 1000).toISOString();

    if (l.keyDailyTokens != null && keyDaily >= l.keyDailyTokens) {
      return { headers, error: this.refuse('key_daily_tokens', 'budget_exceeded', `Daily token budget of ${l.keyDailyTokens} reached. Resets ${resetText(dayReset)}.`, until(dayReset)) };
    }
    if (l.orgDailyTokens != null && orgDaily >= l.orgDailyTokens) {
      return { headers, error: this.refuse('org_daily_tokens', 'budget_exceeded', `The organization's daily token budget is used up. Resets ${resetText(dayReset)}.`, until(dayReset)) };
    }
    if (l.keyMonthlyMessages != null && keyMonthly >= l.keyMonthlyMessages) {
      return { headers, error: this.refuse('key_monthly', 'rate_limited', `Monthly message cap of ${l.keyMonthlyMessages} reached. Resets ${resetText(monthReset)}.`, until(monthReset)) };
    }
    if (l.orgMonthlyMessages != null && orgMonthly >= l.orgMonthlyMessages) {
      return { headers, error: this.refuse('org_monthly', 'rate_limited', `The organization's monthly message cap is used up. Resets ${resetText(monthReset)}.`, until(monthReset)) };
    }

    const checks: [string, string, number, string][] = [];
    if (scope.ip) checks.push(['ip', `ip:${scope.ip}`, this.opts.defaults.ipPerMinute, 'requests from this address']);
    if (scope.sessionId) checks.push(['session', `ses:${scope.sessionId}`, this.opts.defaults.sessionPerMinute, 'messages in this chat']);
    checks.push(['key', `key:${key.key.id}:msg`, l.keyPerMinute, 'messages for this key']);
    checks.push(['org', `org:${key.organization.id}:msg`, l.orgPerMinute, 'messages for this organization']);
    for (const [s, bucket, perMinute, what] of checks) {
      const e = await this.bucket(s, bucket, perMinute, what);
      if (e) return { headers, error: e };
    }

    const [active] = await this.opts.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.runs)
      .where(and(eq(schema.runs.organizationId, key.organization.id), inArray(schema.runs.status, [...ACTIVE_STATUSES])));
    if ((active?.n ?? 0) >= l.orgConcurrentRuns) {
      return { headers, error: this.refuse('org_concurrent', 'rate_limited', 'Too many chats are answering at once for this organization. Try again shortly.', 2) };
    }
    return { headers, error: null };
  }

  private monthlyMessages(id: string, cap: number | null, scope: SQL): Promise<number> {
    if (cap == null) return Promise.resolve(0);
    return this.usage.getOrLoad(`m:${id}`, async () => {
      const [row] = await this.opts.db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.usageEvents)
        .where(and(scope, gte(schema.usageEvents.createdAt, sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`)));
      return row?.n ?? 0;
    });
  }

  private dailyTokens(id: string, cap: number | null, scope: SQL): Promise<number> {
    if (cap == null) return Promise.resolve(0);
    return this.usage.getOrLoad(`d:${id}`, async () => {
      const [row] = await this.opts.db
        .select({ n: sql<number>`coalesce(sum(${schema.usageEvents.inputTokens} + ${schema.usageEvents.outputTokens}), 0)::int` })
        .from(schema.usageEvents)
        .where(and(scope, gte(schema.usageEvents.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`)));
      return row?.n ?? 0;
    });
  }
}

function startOfNextMonthUtc(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function startOfNextDayUtc(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
