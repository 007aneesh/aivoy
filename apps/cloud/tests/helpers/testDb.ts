import { createDatabase, runMigrations, type Database } from '@aivoy/db';
import postgres from 'postgres';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/**
 * Creates a fresh `aivoy_test_*` database on TEST_DATABASE_URL's server and
 * migrates it. Existing databases are never touched.
 */
export async function freshDatabase(prefix = 'cloud'): Promise<Database> {
  const name = `aivoy_test_${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  const url = new URL(TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const cfg = { url: url.toString(), ssl: 'auto' as const };
  await runMigrations(cfg);
  return createDatabase(cfg, { serverless: true });
}
