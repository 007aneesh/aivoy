import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { findRepoRoot, isLocalDatabaseUrl, type DatabaseConfig } from '@aivoy/config';
import * as schema from './schema';

export { schema };
export type * from './schema';

export type Db = PostgresJsDatabase<typeof schema>;

export interface Database {
  db: Db;
  /** Round-trips `select 1`. Resolves with latency in ms, rejects when unreachable. */
  ping(): Promise<number>;
  /** Closes the pool. Waits up to `timeoutSec` for in-flight queries. */
  close(timeoutSec?: number): Promise<void>;
  /**
   * `LISTEN` on a dedicated connection; the driver reconnects and re-listens
   * after a drop. Resolves once listening. Call the returned function to stop.
   */
  listen(channel: string, onMessage: (payload: string) => void): Promise<() => Promise<void>>;
  /** `NOTIFY channel, payload`. Payloads over 8000 bytes are rejected by Postgres. */
  notify(channel: string, payload: string): Promise<void>;
}

export interface CreateDatabaseOptions {
  /** One connection per instance on serverless platforms. Defaults to `!!process.env.VERCEL`. */
  serverless?: boolean;
  /** Application name reported to Postgres (`pg_stat_activity`). */
  applicationName?: string;
}

function sslFor(config: Pick<DatabaseConfig, 'url' | 'ssl'>): false | 'require' {
  if (config.ssl === 'disable') return false;
  if (config.ssl === 'require') return 'require';
  return isLocalDatabaseUrl(config.url) ? false : 'require';
}

/**
 * Creates a connection pool and a Drizzle client. Nothing connects until the
 * first query, and nothing happens at import time.
 */
export function createDatabase(config: DatabaseConfig, opts: CreateDatabaseOptions = {}): Database {
  const serverless = opts.serverless ?? !!process.env.VERCEL;
  const client = postgres(config.url, {
    ssl: sslFor(config),
    max: config.poolMax ?? (serverless ? 1 : 10),
    prepare: false,
    connection: { application_name: opts.applicationName ?? 'aivoy' },
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  return {
    db,
    async ping() {
      const started = performance.now();
      await client`select 1`;
      return Math.round(performance.now() - started);
    },
    async close(timeoutSec = 5) {
      await client.end({ timeout: timeoutSec });
    },
    async listen(channel, onMessage) {
      const { unlisten } = await client.listen(channel, onMessage);
      return unlisten;
    },
    async notify(channel, payload) {
      await client.notify(channel, payload);
    },
  };
}

/**
 * Directory holding the SQL migrations and `meta/_journal.json`. Override with
 * `AIVOY_MIGRATIONS_DIR` when the package is bundled (the Docker image does this).
 */
export function migrationsDir(): string {
  if (process.env.AIVOY_MIGRATIONS_DIR) return resolve(process.env.AIVOY_MIGRATIONS_DIR);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, '../migrations')];
  // When bundled (the CLI), `here` is the bundle's directory: fall back to the repo layout.
  const root = findRepoRoot(here);
  if (root) candidates.push(join(root, 'packages/db/migrations'));
  return candidates.find((dir) => existsSync(join(dir, 'meta', '_journal.json'))) ?? candidates[0]!;
}

interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

export function readJournal(dir: string = migrationsDir()): JournalEntry[] {
  const file = join(dir, 'meta', '_journal.json');
  if (!existsSync(file)) {
    throw new Error(`Migration journal not found at ${file}`);
  }
  const journal = JSON.parse(readFileSync(file, 'utf8')) as { entries: JournalEntry[] };
  return journal.entries;
}

/** Applies pending migrations using a dedicated single connection. */
export async function runMigrations(config: Pick<DatabaseConfig, 'url' | 'ssl'>, dir: string = migrationsDir()): Promise<void> {
  const client = postgres(config.url, { max: 1, ssl: sslFor(config), onnotice: () => {} });
  try {
    await migrate(drizzle(client), { migrationsFolder: dir });
  } finally {
    await client.end({ timeout: 5 });
  }
}

export interface MigrationStatus {
  applied: number;
  pending: string[];
}

/**
 * Compares the journal with `drizzle.__drizzle_migrations`, using the same
 * rule as the Drizzle migrator: an entry is pending when its timestamp is
 * newer than the last applied migration.
 */
export async function migrationStatus(config: Pick<DatabaseConfig, 'url' | 'ssl'>, dir: string = migrationsDir()): Promise<MigrationStatus> {
  const entries = readJournal(dir);
  const client = postgres(config.url, { max: 1, ssl: sslFor(config), onnotice: () => {} });
  try {
    const [exists] = await client<{ exists: boolean }[]>`
      select to_regclass('drizzle.__drizzle_migrations') is not null as exists`;
    if (!exists?.exists) return { applied: 0, pending: entries.map((e) => e.tag) };
    const rows = await client<{ count: number; last: string | null }[]>`
      select count(*)::int as count, max(created_at)::text as last from drizzle.__drizzle_migrations`;
    const last = rows[0]?.last ? Number(rows[0].last) : 0;
    return {
      applied: rows[0]?.count ?? 0,
      pending: entries.filter((e) => e.when > last).map((e) => e.tag),
    };
  } finally {
    await client.end({ timeout: 5 });
  }
}
