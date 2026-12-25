/**
 * Seeds an organization for a load test: an OpenAI-compatible credential
 * pointing at the mock model server, a published assistant and a
 * server-only publishable key (no Origin header needed, as from k6). Uses the
 * runtime's own configuration (DATABASE_URL, AIVOY_MASTER_KEY), so the
 * runtime can decrypt the credential. Prints `{ "publishableKey": ... }`.
 *
 *   pnpm --filter @aivoy/loadtest seed -- --mock-url http://127.0.0.1:4010/v1
 *
 * Each run creates a new organization named "aivoy load test <time>". Never
 * point it at a production database.
 */
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '@aivoy/config';
import { createDatabase, schema, type Database } from '@aivoy/db';
import { createKeyProvider, credentialAad, encryptSecret, type KeyProvider } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';

export interface SeedResult {
  organizationId: string;
  environmentId: string;
  publishableKey: string;
}

export async function seedLoadTest(database: Database, keys: KeyProvider, opts: { mockUrl: string; now?: Date }): Promise<SeedResult> {
  const { db } = database;
  return db.transaction(async (tx) => {
    const [organization] = await tx
      .insert(schema.organizations)
      .values({ name: `aivoy load test ${(opts.now ?? new Date()).toISOString()}`, webhookSigningSecret: randomBytes(16).toString('hex') })
      .returning();
    const orgId = organization!.id;
    const [environment] = await tx.insert(schema.environments).values({ organizationId: orgId, slug: 'production', name: 'Production' }).returning();
    const sealed = await encryptSecret(keys, 'sk-load-test', credentialAad(orgId));
    const [credential] = await tx
      .insert(schema.providerCredentials)
      .values({ organizationId: orgId, provider: 'openai', label: 'mock model', encryptedKey: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyProvider: sealed.keyProvider, keyId: sealed.keyId, model: 'gpt-4o-mini', baseUrl: opts.mockUrl })
      .returning();
    const [assistant] = await tx.insert(schema.assistants).values({ organizationId: orgId }).returning();
    const [version] = await tx
      .insert(schema.assistantVersions)
      .values({
        organizationId: orgId,
        assistantId: assistant!.id,
        version: 1,
        schemaVersion: 1,
        snapshot: {
          schemaVersion: 1,
          persona: { name: 'Load test', avatarUrl: null, greeting: null, suggestedPrompts: [], instructions: null },
          model: { credentialId: credential!.id, provider: 'openai', model: 'gpt-4o-mini', baseUrl: opts.mockUrl },
          tools: [],
          ui: { theme: {}, enabledClientTools: [] },
        },
      })
      .returning();
    await tx.update(schema.environments).set({ activeVersionId: version!.id }).where(eq(schema.environments.id, environment!.id));
    const [key] = await tx
      .insert(schema.publishableKeys)
      .values({ organizationId: orgId, environmentId: environment!.id, publicToken: `pk_load_${randomBytes(12).toString('hex')}`, allowedOrigins: [] })
      .returning();
    return { organizationId: orgId, environmentId: environment!.id, publishableKey: key!.publicToken };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--mock-url');
  const mockUrl = at >= 0 ? args[at + 1]! : 'http://127.0.0.1:4010/v1';
  const config = loadConfig({ scope: 'secrets' });
  const database = createDatabase(config.database);
  try {
    const result = await seedLoadTest(database, createKeyProvider(config.secrets), { mockUrl });
    console.log(JSON.stringify(result));
  } finally {
    await database.close();
  }
}
