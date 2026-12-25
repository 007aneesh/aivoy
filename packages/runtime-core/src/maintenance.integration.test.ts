import { schema, type Database } from '@aivoy/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Maintenance } from './maintenance';
import { RunStore } from './store';
import { freshDatabase, seedPublished, silentLogger, TEST_DATABASE_URL } from './test-support';

describe.skipIf(!TEST_DATABASE_URL)('Maintenance', () => {
  let database: Database;
  beforeAll(async () => {
    ({ database } = await freshDatabase('maintenance'));
  });
  afterAll(async () => {
    await database?.close();
  });

  const exists = async (name: string) => {
    const [r] = await database.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_class where relname = ${name}`);
    return r!.n === 1;
  };

  it('creates partitions ahead, drops expired months, and deletes expired rows', async () => {
    const seeded = await seedPublished(database);
    const store = new RunStore(database.db);
    const base = { organizationId: seeded.organization.id, environmentId: seeded.environment.id, keyId: seeded.key.id };

    // A conversation from long ago, with messages and a run with steps, in their own old partitions.
    await database.db.execute(sql`select aivoy_ensure_partitions('messages', '2024-01-10T00:00:00Z', 0)`);
    await database.db.execute(sql`select aivoy_ensure_partitions('run_steps', '2024-01-10T00:00:00Z', 0)`);
    const [old] = await database.db.insert(schema.conversations).values({ ...base, sessionId: 'ses_old', createdAt: new Date('2024-01-10T00:00:00Z') }).returning();
    await store.appendMessages(old!.id, crypto.randomUUID(), [{ role: 'user', text: 'old' }]);
    const [oldRun] = await database.db.insert(schema.runs).values({ ...base, conversationId: old!.id, versionId: crypto.randomUUID(), source: 'v2', status: 'completed', createdAt: new Date('2024-01-10T00:00:01Z') }).returning();
    await store.appendSteps(oldRun!.id, [{ seq: 1, event: { type: 'run.started', runId: oldRun!.id, conversationId: old!.id } }]);
    const [oldV1] = await database.db.insert(schema.runs).values({ ...base, conversationId: null, versionId: crypto.randomUUID(), source: 'v1', status: 'completed', createdAt: new Date('2024-01-11T00:00:00Z') }).returning();

    // A current conversation that must survive.
    const fresh = await store.createConversation({ ...base, sessionId: 'ses_new' });
    await store.appendMessages(fresh.id, crypto.randomUUID(), [{ role: 'user', text: 'new' }]);

    // An expired session and an idle bucket.
    await database.db.insert(schema.sessions).values({ ...base, expiresAt: new Date(Date.now() - 30 * 24 * 3600 * 1000) });
    await database.db.insert(schema.rateLimitBuckets).values({ key: 'ip:old', tokens: 1, updatedAt: new Date(Date.now() - 2 * 3600 * 1000) });
    await database.db.insert(schema.rateLimitBuckets).values({ key: 'ip:live', tokens: 1 });

    const m = new Maintenance({ database, logger: silentLogger, retention: { conversationDays: 90, runStepsDays: 30 } });
    const report = await m.runOnce();
    expect(report).toMatchObject({ conversationsDeleted: 1, v1RunsDeleted: 1, sessionsDeleted: 1, bucketsDeleted: 1, defaultPartitionRows: 0 });
    expect(report!.partitionsDropped).toEqual(expect.arrayContaining(['messages_p2024_01', 'run_steps_p2024_01']));
    expect(await exists('messages_p2024_01')).toBe(false);

    // Three months ahead exist for both tables.
    const ahead = new Date();
    ahead.setUTCMonth(ahead.getUTCMonth() + 3, 1);
    const suffix = `${ahead.getUTCFullYear()}_${String(ahead.getUTCMonth() + 1).padStart(2, '0')}`;
    expect(await exists(`messages_p${suffix}`)).toBe(true);
    expect(await exists(`run_steps_p${suffix}`)).toBe(true);

    expect(await store.getRun(oldV1!.id)).toBeNull();
    expect(await store.history(fresh.id)).toEqual([{ role: 'user', text: 'new' }]);
    const [buckets] = await database.db.execute<{ n: number }>(sql`select count(*)::int as n from rate_limit_buckets`);
    expect(buckets!.n).toBe(1);

    // A second pass has nothing left to do.
    expect(await m.runOnce()).toMatchObject({ partitionsCreated: 0, partitionsDropped: [], conversationsDeleted: 0 });
  });

  it('lets only one instance manage partitions at a time', async () => {
    const m = new Maintenance({ database, logger: silentLogger, retention: { conversationDays: 90, runStepsDays: 30 } });
    const holder = database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(7314002)`);
      expect(await m.runOnce()).toBeNull();
    });
    await holder;
    expect(await m.runOnce()).not.toBeNull();
  });
});
