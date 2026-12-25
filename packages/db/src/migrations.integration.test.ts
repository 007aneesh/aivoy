/**
 * Runs against a real Postgres. Set TEST_DATABASE_URL to a server this test
 * may create databases on (CI uses a service container). Each run creates a
 * fresh `aivoy_test_*` database and migrates it, so nothing existing is
 * modified or dropped. Skipped when unset.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, migrationStatus, migrationsDir, readJournal, runMigrations, schema } from './index';

const url = process.env.TEST_DATABASE_URL;
const cfg = { url: '', ssl: 'auto' as const };

describe('journal', () => {
  it('lists every SQL file exactly once, in order', () => {
    const files = readdirSync(migrationsDir())
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.replace(/\.sql$/, ''))
      .sort();
    const entries = readJournal();
    expect(entries.map((e) => e.tag)).toEqual(files);
    expect(entries.map((e) => e.idx)).toEqual(files.map((_, i) => i));
    const whens = entries.map((e) => e.when);
    expect([...whens].sort((a, b) => a - b)).toEqual(whens);
  });

  it('dates every v2 migration after the last v1 one, or v1 databases would skip it', () => {
    // 0004's date in the original journal: what v1 databases have recorded as applied last.
    const lastV1 = 1778390892392;
    expect(readJournal().slice(5).filter((e) => e.when <= lastV1).map((e) => e.tag)).toEqual([]);
  });
});

describe.skipIf(!url)('migrations against Postgres', () => {
  beforeAll(async () => {
    const name = `aivoy_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    cfg.url = target.toString();
  });

  it('applies every migration to an empty database', async () => {
    expect((await migrationStatus(cfg)).pending).toHaveLength(readJournal().length);
    await runMigrations(cfg);
    expect(await migrationStatus(cfg)).toEqual({ applied: readJournal().length, pending: [] });
  });

  it('is a no-op when run again', async () => {
    await runMigrations(cfg);
    expect((await migrationStatus(cfg)).pending).toEqual([]);
  });

  it('produces tables the schema can query', async () => {
    const database = createDatabase(cfg, { serverless: true });
    try {
      expect(await database.ping()).toBeGreaterThanOrEqual(0);
      const rows = await database.db.select().from(schema.assistants).limit(1);
      expect(rows).toEqual([]);
      expect(await database.db.select().from(schema.runSteps).limit(1)).toEqual([]);
    } finally {
      await database.close();
    }
  });

  it('delivers NOTIFY payloads to a listener until it stops listening', async () => {
    const listener = createDatabase(cfg, { serverless: true });
    const sender = createDatabase(cfg, { serverless: true });
    try {
      const got: string[] = [];
      const stop = await listener.listen('aivoy_test', (p) => got.push(p));
      await sender.notify('aivoy_test', 'run-1:3');
      await expect.poll(() => got).toEqual(['run-1:3']);
      await stop();
      await sender.notify('aivoy_test', 'run-1:4');
      await new Promise((r) => setTimeout(r, 100));
      expect(got).toEqual(['run-1:3']);
    } finally {
      await listener.close();
      await sender.close();
    }
  });

  it('creates monthly partitions with UTC bounds and drops only whole expired months, in any session time zone', async () => {
    for (const zone of ['Asia/Kolkata', 'America/New_York']) {
      const sql = postgres(cfg.url, { max: 1, onnotice: () => {}, connection: { TimeZone: zone } });
      try {
        await sql`select aivoy_ensure_partitions('run_steps', '2025-01-15T00:00:00Z', 1)`;
        const bounds = await sql<{ name: string; bound: string }[]>`
          select c.relname as name, pg_get_expr(c.relpartbound, c.oid) as bound
          from pg_inherits i join pg_class c on c.oid = i.inhrelid
          where i.inhparent = 'run_steps'::regclass and c.relname = 'run_steps_p2025_03'`;
        // Bounds print in the session zone; compare instants instead.
        const [from, to] = [...bounds[0]!.bound.matchAll(/'([^']+)'/g)].map((m) => new Date(m[1]!).toISOString());
        expect([from, to]).toEqual(['2025-03-01T00:00:00.000Z', '2025-04-01T00:00:00.000Z']);

        const dropped = await sql<{ name: string }[]>`select aivoy_drop_partitions_before('run_steps', '2025-03-01T00:00:00Z') as name`;
        // Each pass recreates January and February, then drops exactly those two; March stays.
        expect(dropped.map((r) => r.name)).toEqual(['run_steps_p2025_01', 'run_steps_p2025_02']);
        const [left] = await sql<{ n: number }[]>`
          select count(*)::int as n from pg_class where relname in ('run_steps_p2025_01', 'run_steps_p2025_02', 'run_steps_default')`;
        expect(left!.n).toBe(1);
      } finally {
        await sql.end();
      }
    }
  });
});

describe.skipIf(!url)('migration 0007 on an M3a database with data', () => {
  it('moves messages and run steps into the partitioned tables without losing a row', async () => {
    const name = `aivoy_test_m3a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    const db = { url: target.toString(), ssl: 'auto' as const };

    // Migrations up to and including 0006, as an M3a deployment has them.
    const dir = mkdtempSync(join(tmpdir(), 'aivoy-m3a-'));
    cpSync(migrationsDir(), dir, { recursive: true });
    const journalPath = join(dir, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    journal.entries = journal.entries.filter((e: { tag: string }) => e.tag.slice(0, 4) <= '0006');
    writeFileSync(journalPath, JSON.stringify(journal));
    await runMigrations(db, dir);

    const sql = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const [org] = await sql`insert into organizations (name, webhook_signing_secret) values ('M3a', 'x') returning id`;
      const [env] = await sql`insert into environments (organization_id, slug, name) values (${org!.id}, 'development', 'Development') returning id`;
      const [conv] = await sql`insert into conversations (organization_id, environment_id, session_id, created_at) values (${org!.id}, ${env!.id}, 'ses_x', '2026-11-20T10:00:00Z') returning id`;
      const [run] = await sql`insert into runs (organization_id, environment_id, conversation_id, version_id, source, status, created_at)
        values (${org!.id}, ${env!.id}, ${conv!.id}, gen_random_uuid(), 'v2', 'completed', '2026-11-20T10:00:01Z') returning id`;
      await sql`insert into messages (conversation_id, seq, role, content, run_id) values
        (${conv!.id}, 1, 'user', '"hi"', ${run!.id}), (${conv!.id}, 2, 'assistant', '"hello"', ${run!.id})`;
      await sql`insert into run_steps (run_id, seq, type, payload) select ${run!.id}, g, 'message.delta', '{}' from generate_series(1, 5) g`;

      await runMigrations(db);

      const [counts] = await sql<{ m: number; s: number; md: number; sd: number }[]>`select
        (select count(*)::int from messages) as m, (select count(*)::int from run_steps) as s,
        (select count(*)::int from messages_default) as md, (select count(*)::int from run_steps_default) as sd`;
      expect(counts).toEqual({ m: 2, s: 5, md: 0, sd: 0 });
      const [moved] = await sql`select tableoid::regclass::text as part, run_created_at from run_steps limit 1`;
      expect(moved!.part).toBe('run_steps_p2026_11');
      expect(new Date(moved!.run_created_at).toISOString()).toBe('2026-11-20T10:00:01.000Z');
      // The primary keys still refuse a duplicate sequence number.
      await expect(sql`insert into run_steps (run_id, run_created_at, seq, type, payload) values (${run!.id}, '2026-11-20T10:00:01Z', 1, 'x', '{}')`).rejects.toThrow(/duplicate key/);
      await expect(sql`insert into messages (conversation_id, conversation_created_at, seq, role, content) values (${conv!.id}, '2026-11-20T10:00:00Z', 1, 'user', '"dup"')`).rejects.toThrow(/duplicate key/);
      // Deleting the conversation still cascades into the partitioned tables.
      await sql`delete from conversations where id = ${conv!.id}`;
      const [after] = await sql<{ m: number; s: number }[]>`select (select count(*)::int from messages) as m, (select count(*)::int from run_steps) as s`;
      expect(after).toEqual({ m: 0, s: 0 });
    } finally {
      await sql.end();
    }
  });
});

describe.skipIf(!url)('knowledge tables (migration 0008)', () => {
  it('searches by vector and keeps a credential in use, but lets an organization go with everything it owns', async () => {
    const sql = postgres(cfg.url, { max: 1, onnotice: () => {} });
    const vec = (i: number) => `[${Array.from({ length: 1536 }, (_, n) => (n === i ? 1 : 0)).join(',')}]`;
    try {
      const [org] = await sql`insert into organizations (name, webhook_signing_secret) values ('KB', 'x') returning id`;
      const [cred] = await sql`insert into provider_credentials (organization_id, provider, label, encrypted_key, model) values (${org!.id}, 'openai', 'k', 'x', 'm') returning id`;
      const [col] = await sql`insert into kb_collections (organization_id, name, embedding_credential_id, embedding_model) values (${org!.id}, 'Docs', ${cred!.id}, 'text-embedding-3-small') returning id`;
      const [src] = await sql`insert into kb_sources (organization_id, collection_id, type, name) values (${org!.id}, ${col!.id}, 'upload', 'Files') returning id`;
      const [blob] = await sql`insert into kb_blobs (organization_id, sha256, size_bytes, storage, data) values (${org!.id}, 'h', 1, 'postgres', '\\x00') returning id`;
      const [doc] = await sql`insert into kb_documents (organization_id, collection_id, source_id, uri, title, mime_type, blob_id) values (${org!.id}, ${col!.id}, ${src!.id}, 'a.md', 'A', 'text/markdown', ${blob!.id}) returning id`;
      for (const i of [0, 1]) {
        await sql`insert into kb_chunks (organization_id, collection_id, document_id, position, heading_path, content, content_hash, tokens, embedding, search)
          values (${org!.id}, ${col!.id}, ${doc!.id}, ${i}, '[]', ${`chunk ${i}`}, ${`h${i}`}, 2, ${vec(i)}::vector, to_tsvector('english', ${`chunk ${i}`}))`;
      }
      const [nearest] = await sql`select content from kb_chunks where collection_id = ${col!.id} order by embedding <=> ${vec(1)}::vector limit 1`;
      expect(nearest!.content).toBe('chunk 1');

      await expect(sql`delete from provider_credentials where id = ${cred!.id}`).rejects.toThrow(/foreign key/);
      await sql`delete from organizations where id = ${org!.id}`;
      const [left] = await sql`select (select count(*)::int from kb_chunks) as chunks, (select count(*)::int from kb_documents) as documents, (select count(*)::int from kb_blobs) as blobs`;
      expect(left).toEqual({ chunks: 0, documents: 0, blobs: 0 });
    } finally {
      await sql.end();
    }
  });
});
