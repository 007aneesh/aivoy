import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import { credentialAad, decryptSecret, LocalKeyProvider } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedLoadTest } from './seed';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)('load test seed', () => {
  let database: Database;
  const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 7).toString('base64') });

  beforeAll(async () => {
    // A uniquely named database; nothing existing is touched.
    const name = `aivoy_test_loadseed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const url = new URL(TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    await runMigrations({ url: url.toString(), ssl: 'auto' });
    database = createDatabase({ url: url.toString(), ssl: 'auto', poolMax: 2 } as Parameters<typeof createDatabase>[0]);
  });
  afterAll(async () => {
    await database?.close();
  });

  it('creates a published, server-only key whose credential points at the mock and decrypts with the runtime key', async () => {
    const out = await seedLoadTest(database, keys, { mockUrl: 'http://mock:4010/v1' });
    expect(out.publishableKey).toMatch(/^pk_load_[0-9a-f]{24}$/);
    const [key] = await database.db.select().from(schema.publishableKeys).where(eq(schema.publishableKeys.publicToken, out.publishableKey));
    expect(key!.allowedOrigins).toEqual([]);
    const [env] = await database.db.select().from(schema.environments).where(eq(schema.environments.id, out.environmentId));
    expect(env!.activeVersionId).not.toBeNull();
    const [cred] = await database.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.organizationId, out.organizationId));
    expect(cred!.baseUrl).toBe('http://mock:4010/v1');
    const apiKey = await decryptSecret(keys, { ciphertext: cred!.encryptedKey, wrappedKey: cred!.wrappedKey, keyProvider: cred!.keyProvider, keyId: cred!.keyId }, credentialAad(out.organizationId));
    expect(apiKey).toBe('sk-load-test');
  });
});
