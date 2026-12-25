/**
 * Runs against a real Postgres. Set TEST_DATABASE_URL to a server this test
 * may create databases on (CI uses a service container). Each run creates a
 * fresh `aivoy_test_*` database and migrates it, so nothing existing is
 * modified or dropped. Skipped when unset.
 */
import { readdirSync } from 'node:fs';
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

});
