import { schema, type Database } from '@aivoy/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContextLoader, type KeyContext } from './context';
import { effectiveLimits, LimitPolicy, type LimitDefaults } from './limits';
import { MemoryRateLimiter } from './ratelimit';
import { RunStore } from './store';
import { freshDatabase, seedPublished, TEST_DATABASE_URL, testKeys } from './test-support';

const defaults: LimitDefaults = { ipPerMinute: 100, sessionPerMinute: 100, messagesPerSession: 200, keySessionsPerMinute: 100, keyPerMinute: 100, orgPerMinute: 100, orgConcurrentRuns: 100 };

describe('effectiveLimits', () => {
  const key = (over: Partial<KeyContext['key']> = {}, limits: KeyContext['limits'] = null) =>
    ({ key: { sessionsPerMinute: null, messagesPerMinute: null, messagesPerSession: null, monthlyMessageCap: null, dailyTokenCap: null, ...over }, limits }) as unknown as KeyContext;

  it('uses the key override, then the organization override, then the instance default', () => {
    expect(effectiveLimits(key(), defaults)).toMatchObject({ keyPerMinute: 100, orgPerMinute: 100, orgConcurrentRuns: 100, messagesPerSession: 200 });
    expect(effectiveLimits(key({ messagesPerMinute: 5, messagesPerSession: 9 }), defaults)).toMatchObject({ keyPerMinute: 5, messagesPerSession: 9 });
    const org = { messagesPerMinute: 7, concurrentRuns: 2, monthlyMessageCap: 50, dailyTokenBudget: 1000 } as KeyContext['limits'];
    expect(effectiveLimits(key({}, org), defaults)).toMatchObject({ orgPerMinute: 7, orgConcurrentRuns: 2, orgMonthlyMessages: 50, orgDailyTokens: 1000 });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('LimitPolicy', () => {
  let database: Database;
  beforeAll(async () => {
    ({ database } = await freshDatabase('limits'));
  });
  afterAll(async () => {
    await database?.close();
  });

  async function setup(over: Parameters<typeof seedPublished>[1] = {}, d: Partial<LimitDefaults> = {}) {
    const seeded = await seedPublished(database, over);
    const key = await new ContextLoader(database.db, testKeys, { cache: false }).byId(seeded.key.id, seeded.organization.id);
    const policy = new LimitPolicy({ db: database.db, limiter: new MemoryRateLimiter(), defaults: { ...defaults, ...d } });
    return { seeded, key, policy };
  }

  const usage = (key: KeyContext, tokens = 10) =>
    new RunStore(database.db).recordUsage({ organizationId: key.organization.id, keyId: key.key.id, provider: 'openai', model: 'm', inputTokens: tokens, outputTokens: 0, toolCallCount: 0, costMicros: null });

  it('reports the key monthly cap with v1 headers and refuses once it is used up', async () => {
    const { key, policy } = await setup({ key: { monthlyMessageCap: 1 } });
    const before = await policy.checkMessage(key, { ip: null, sessionId: null });
    expect(before.error).toBeNull();
    expect(before.headers['X-RateLimit-Remaining']).toBe('1');
    await usage(key);
    // A fresh policy: the 5 s usage cache would otherwise hide the new row.
    const after = await new LimitPolicy({ db: database.db, limiter: new MemoryRateLimiter(), defaults }).checkMessage(key, { ip: null, sessionId: null });
    expect(after.headers['X-RateLimit-Remaining']).toBe('0');
    expect(after.error).toMatchObject({ code: 'rate_limited', status: 429, scope: 'key_monthly' });
    expect(after.error!.retryAfterSec).toBeGreaterThan(0);
  });

  it('applies the organization monthly cap and daily token budget across its keys', async () => {
    const { seeded, key } = await setup();
    await database.db.insert(schema.organizationLimits).values({ organizationId: seeded.organization.id, dailyTokenBudget: 15 });
    const withLimits = await new ContextLoader(database.db, testKeys, { cache: false }).byId(seeded.key.id, seeded.organization.id);
    await usage(key, 20);
    const r = await new LimitPolicy({ db: database.db, limiter: new MemoryRateLimiter(), defaults }).checkMessage(withLimits, { ip: null, sessionId: null });
    expect(r.error).toMatchObject({ code: 'budget_exceeded', scope: 'org_daily_tokens' });
  });

  it('applies a key messages-per-minute override', async () => {
    const { key, policy } = await setup({ key: { messagesPerMinute: 2 } });
    const scope = { ip: null, sessionId: null };
    expect((await policy.checkMessage(key, scope)).error).toBeNull();
    expect((await policy.checkMessage(key, scope)).error).toBeNull();
    expect((await policy.checkMessage(key, scope)).error).toMatchObject({ code: 'rate_limited', scope: 'key' });
  });

  it('limits one IP and one session without affecting others', async () => {
    const { key, policy } = await setup({}, { ipPerMinute: 1, sessionPerMinute: 1 });
    expect((await policy.checkMessage(key, { ip: '203.0.113.1', sessionId: null })).error).toBeNull();
    expect((await policy.checkMessage(key, { ip: '203.0.113.1', sessionId: null })).error).toMatchObject({ scope: 'ip' });
    expect((await policy.checkMessage(key, { ip: '203.0.113.2', sessionId: 's1' })).error).toBeNull();
    expect((await policy.checkMessage(key, { ip: '203.0.113.3', sessionId: 's1' })).error).toMatchObject({ scope: 'session' });
  });

  it('refuses a message when the organization has its concurrent runs in flight', async () => {
    const { seeded, key, policy } = await setup({}, { orgConcurrentRuns: 2 });
    const store = new RunStore(database.db);
    const base = { organizationId: seeded.organization.id, environmentId: seeded.environment.id, conversationId: null, keyId: seeded.key.id, versionId: crypto.randomUUID(), source: 'v1' as const };
    await store.createRun(base);
    expect((await policy.checkMessage(key, { ip: null, sessionId: null })).error).toBeNull();
    await store.createRun(base);
    expect((await policy.checkMessage(key, { ip: null, sessionId: null })).error).toMatchObject({ code: 'rate_limited', scope: 'org_concurrent' });
  });

  it('limits new sessions per key', async () => {
    const { key, policy } = await setup({ key: { sessionsPerMinute: 1 } });
    expect(await policy.checkSession(key, '198.51.100.1')).toBeNull();
    expect(await policy.checkSession(key, '198.51.100.2')).toMatchObject({ code: 'rate_limited', scope: 'key_sessions' });
  });
});
