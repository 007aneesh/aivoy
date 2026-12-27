/**
 * Test helpers shared by the Postgres tests in this package. Not exported
 * from the package entry.
 */
import { randomBytes } from 'node:crypto';
import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import { ModelError, type ModelEvent, type ModelPort, type ModelRequest } from '@aivoy/llm';
import { createKeyProvider, credentialAad, encryptSecret, generateIdentityKey, type KeyProvider } from '@aivoy/secrets';
import { createLogger } from '@aivoy/observability';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import type { ChatContext, ServerTool } from './context';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL;

export const silentLogger = createLogger({ level: 'error', write: () => {} });

/** Creates and migrates a uniquely named database. Nothing existing is touched. */
export async function freshDatabase(label: string): Promise<{ database: Database; url: string }> {
  const name = `aivoy_test_${label}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  const target = new URL(TEST_DATABASE_URL!);
  target.pathname = `/${name}`;
  const url = target.toString();
  await runMigrations({ url, ssl: 'auto' });
  return { database: createDatabase({ url, ssl: 'auto', poolMax: 5 } as Parameters<typeof createDatabase>[0]), url };
}

export const weatherTool: ServerTool = { id: 't-weather', name: 'getWeather', description: 'Weather', parameters: { type: 'object' }, webhookUrl: 'https://example.test/w', renderAs: null };

/** Inserts an organization, environment and key, and returns a chat context over them. */
export async function seedContext(database: Database, over: { perTurnTokenCap?: number | null; monthlyMessageCap?: number | null; tools?: ServerTool[] } = {}): Promise<ChatContext> {
  const { db } = database;
  const [organization] = await db.insert(schema.organizations).values({ name: 'Run Co', webhookSigningSecret: randomBytes(16).toString('hex') }).returning();
  const [environment] = await db.insert(schema.environments).values({ organizationId: organization!.id, slug: 'development', name: 'Development' }).returning();
  const [key] = await db
    .insert(schema.publishableKeys)
    .values({
      organizationId: organization!.id,
      environmentId: environment!.id,
      publicToken: `pk_test_${randomBytes(8).toString('hex')}`,
      perTurnTokenCap: over.perTurnTokenCap ?? null,
      monthlyMessageCap: over.monthlyMessageCap ?? null,
    })
    .returning();
  return {
    key: key!,
    organization: organization!,
    environment: { id: environment!.id, slug: environment!.slug, name: environment!.name },
    limits: null,
    release: { versionId: crypto.randomUUID(), version: 1 },
    snapshot: {
      schemaVersion: 1,
      persona: { name: 'Tester', avatarUrl: null, greeting: null, suggestedPrompts: [], instructions: null },
      model: { credentialId: 'cred', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null },
      tools: [],
      ui: { theme: {}, enabledClientTools: [] },
    },
    model: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, credentialId: 'cred', apiKey: 'sk-test' },
    tools: over.tools ?? [weatherTool],
    webhookSecret: organization!.webhookSigningSecret,
  };
}

export const usageEvent: ModelEvent = { type: 'usage', input: 12, output: 8, costMicros: 40 };
export const finishEvent: ModelEvent = { type: 'finish', reason: 'stop', model: 'gpt-4o-mini', provider: 'openai' };
export const toolFinish: ModelEvent = { type: 'finish', reason: 'tool_calls', model: 'gpt-4o-mini', provider: 'openai' };

/**
 * A model driven by the test. Each call takes the next script entry: a list
 * of events, or `'block'` to wait until the run is aborted.
 */
export function scriptedModel(script: (ModelEvent[] | 'block')[]) {
  const requests: ModelRequest[] = [];
  const port: ModelPort = {
    async *stream(req) {
      requests.push(req);
      const step = script.shift();
      if (!step) throw new Error('model called more often than scripted');
      if (step === 'block') {
        yield { type: 'text-delta', text: 'thinking' };
        await new Promise<void>((_, reject) => {
          if (req.signal?.aborted) reject(new ModelError('cancelled', 'aborted'));
          req.signal?.addEventListener('abort', () => reject(new ModelError('cancelled', 'aborted')), { once: true });
        });
        return;
      }
      for (const e of step) yield e;
    },
  };
  return { port, requests };
}

export const reply = (text: string): ModelEvent[] => [{ type: 'text-delta', text }, usageEvent, finishEvent];

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

export async function until(check: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not met in time');
}

export const testKeys: KeyProvider = createKeyProvider({ provider: 'local', masterKey: randomBytes(32).toString('base64') });

/**
 * An organization with a credential, an assistant published as version 1 to
 * its Development environment, and a key serving it.
 */
export async function seedPublished(
  database: Database,
  over: { allowedOrigins?: string[]; key?: Partial<typeof schema.publishableKeys.$inferInsert>; apiKey?: string } = {},
) {
  const { db } = database;
  const [organization] = await db.insert(schema.organizations).values({ name: 'Published Co', webhookSigningSecret: randomBytes(16).toString('hex') }).returning();
  const orgId = organization!.id;
  const [environment] = await db.insert(schema.environments).values({ organizationId: orgId, slug: 'development', name: 'Development' }).returning();
  const sealed = await encryptSecret(testKeys, over.apiKey ?? 'sk-test-one', credentialAad(orgId));
  const [credential] = await db
    .insert(schema.providerCredentials)
    .values({ organizationId: orgId, provider: 'openai', label: 'test', encryptedKey: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyProvider: sealed.keyProvider, keyId: sealed.keyId, model: 'gpt-4o-mini' })
    .returning();
  const [assistant] = await db.insert(schema.assistants).values({ organizationId: orgId }).returning();
  const snapshot = (name: string, tools: unknown[] = []) => ({
    schemaVersion: 1,
    persona: { name, avatarUrl: null, greeting: null, suggestedPrompts: [], instructions: null },
    model: { credentialId: credential!.id, provider: 'openai', model: 'gpt-4o-mini', baseUrl: null },
    tools,
    ui: { theme: {}, enabledClientTools: [] },
  });
  const [v1] = await db.insert(schema.assistantVersions).values({ organizationId: orgId, assistantId: assistant!.id, version: 1, schemaVersion: 1, snapshot: snapshot('Version one') }).returning();
  await db.update(schema.environments).set({ activeVersionId: v1!.id }).where(eq(schema.environments.id, environment!.id));
  const [key] = await db
    .insert(schema.publishableKeys)
    .values({ organizationId: orgId, environmentId: environment!.id, publicToken: `pk_test_${randomBytes(8).toString('hex')}`, allowedOrigins: over.allowedOrigins ?? ['https://shop.example'], ...over.key })
    .returning();
  /** Publishes a new version and points the environment at it, as the console does. */
  async function publish(name: string, tools: unknown[] = []) {
    const [v] = await db.insert(schema.assistantVersions).values({ organizationId: orgId, assistantId: assistant!.id, version: 2, schemaVersion: 1, snapshot: snapshot(name, tools) }).returning();
    await db.update(schema.environments).set({ activeVersionId: v!.id }).where(eq(schema.environments.id, environment!.id));
    return v!;
  }
  return { organization: organization!, environment: environment!, credential: credential!, key: key!, publish };
}

/** An identity signing key for an environment, stored as the console stores it. Returns what the customer would copy. */
export async function seedIdentityKey(database: Database, at: { organizationId: string; environmentId: string }, provider: KeyProvider = testKeys) {
  const { kid, secret, sealed } = await generateIdentityKey(provider, at.organizationId);
  const [row] = await database.db
    .insert(schema.identitySigningKeys)
    .values({ ...at, kid, encryptedSecret: sealed.ciphertext, wrappedKey: sealed.wrappedKey!, keyProvider: sealed.keyProvider!, keyId: sealed.keyId! })
    .returning();
  return { row: row!, kid, secret };
}
