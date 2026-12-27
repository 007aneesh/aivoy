/**
 * The chat path (in @aivoy/runtime-core, run by apps/runtime) reads the
 * active published version of the key's environment, as the console's
 * release services write it. Needs TEST_DATABASE_URL; skipped when unset.
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { schema, type Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadChatContext as loadForKey, parseBearer, resolveKey, RuntimeError } from '@aivoy/runtime-core';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const masterKey = Buffer.alloc(32, 4).toString('base64');
const keys = new LocalKeyProvider({ masterKey });

/** Key lookup plus context load, as the runtime's routes do it. */
async function loadChatContext(db: Database['db'], keyProvider: LocalKeyProvider, authorization: string | null, origin: string | null, opts?: { decrypt?: boolean }) {
  const key = await resolveKey(db, parseBearer(authorization), origin);
  return loadForKey(db, keyProvider, key, opts);
}

async function expectChatError(p: Promise<unknown>, status: number, message: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RuntimeError);
  expect((err as RuntimeError).status).toBe(status);
  expect((err as RuntimeError).message).toMatch(message);
}

describe.skipIf(!TEST_DATABASE_URL)('chat context', () => {
  let database: Database;
  let db: Database['db'];
  let actor: svc.ServiceActor;
  let devKey: string;
  let prodKey: string;

  beforeAll(async () => {
    database = await freshDatabase('chat');
    db = database.db;
    const user = await svc.upsertUser(db, { provider: 'dev', subject: 'owner', email: 'owner@example.com', name: null });
    const org = await svc.createOrganization(db, keys, { name: 'Chat Co', ownerUserId: user.id, ownerLabel: 'owner@example.com' });
    actor = { userId: user.id, organizationId: org.id, role: 'owner', label: 'owner@example.com' };
    await svc.createCredential(db, keys, actor, { provider: 'anthropic', label: 'main', apiKey: 'sk-ant-live-key', model: 'claude-x', baseUrl: null });
    devKey = (await svc.createKey(db, actor, { label: 'dev', environment: 'development', allowedOrigins: ['https://dev.example'], monthlyMessageCap: null })).publicToken;
    prodKey = (await svc.createKey(db, actor, { label: 'prod', environment: 'production', allowedOrigins: [], monthlyMessageCap: 10 })).publicToken;
  });

  afterAll(async () => {
    await database?.close();
  });

  const draft = (greeting: string) => ({ name: 'Bot', greeting, systemPrompt: `Say ${greeting}`, suggestedPrompts: [], providerCredentialId: null, avatarUrl: null, theme: {} });

  it('rejects missing, unknown and wrong-origin keys', async () => {
    await expectChatError(loadChatContext(db, keys, null, null), 401, /Missing/);
    await expectChatError(loadChatContext(db, keys, 'Bearer pk_nope', null), 401, /Invalid or revoked/);
    await expectChatError(loadChatContext(db, keys, `Bearer ${devKey}`, 'https://evil.example'), 403, /not allowed/);
  });

  it('answers 409 until something is published', async () => {
    await expectChatError(loadChatContext(db, keys, `Bearer ${devKey}`, 'https://dev.example'), 409, /Nothing is published to Development/);
  });

  it('serves the published version, never the draft', async () => {
    await svc.saveDraft(db, actor, draft('v1'));
    await svc.publish(db, actor, 'development');
    await svc.saveDraft(db, actor, draft('draft-only'));
    const ctx = await loadChatContext(db, keys, `Bearer ${devKey}`, 'https://dev.example');
    expect(ctx.release.version).toBe(1);
    expect(ctx.snapshot.persona.greeting).toBe('v1');
    expect(ctx.snapshot.persona.instructions).toBe('Say v1');
    expect(ctx.model.apiKey).toBe('sk-ant-live-key');
    expect(ctx.model).toMatchObject({ provider: 'anthropic', model: 'claude-x' });
    // Production has its own pointer and nothing on it yet.
    await expectChatError(loadChatContext(db, keys, `Bearer ${prodKey}`, null), 409, /Production/);
  });

  it('switches on the next request after promote and rollback', async () => {
    await svc.publish(db, actor, 'development'); // v2 = draft-only
    expect((await loadChatContext(db, keys, `Bearer ${devKey}`, 'https://dev.example')).snapshot.persona.greeting).toBe('draft-only');
    await svc.promote(db, actor);
    expect((await loadChatContext(db, keys, `Bearer ${prodKey}`, null)).release.version).toBe(2);

    const v1 = (await svc.listVersions(db, actor)).find((v) => v.version === 1)!;
    await svc.rollback(db, actor, 'production', v1.id);
    const after = await loadChatContext(db, keys, `Bearer ${prodKey}`, null);
    expect(after.release.version).toBe(1);
    expect(after.snapshot.persona.greeting).toBe('v1');
  });

  it('skips decryption for the config route', async () => {
    const ctx = await loadChatContext(db, keys, `Bearer ${prodKey}`, null, { decrypt: false });
    expect(ctx.model.apiKey).toBe('');
    expect(ctx.snapshot.persona.name).toBe('Bot');
  });

  it('decrypts a legacy v1 credential that a migrated version references', async () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(masterKey, 'base64'), iv);
    const ct = Buffer.concat([cipher.update('sk-legacy-v1', 'utf8'), cipher.final()]);
    const legacy = Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]).toString('base64');
    const [cred] = await db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.organizationId, actor.organizationId));
    await db
      .update(schema.providerCredentials)
      .set({ encryptedKey: legacy, wrappedKey: null, keyProvider: null, keyId: null })
      .where(eq(schema.providerCredentials.id, cred!.id));
    expect((await loadChatContext(db, keys, `Bearer ${prodKey}`, null)).model.apiKey).toBe('sk-legacy-v1');

    const report = await svc.rewrapAllCredentials(db, keys);
    expect(report).toMatchObject({ scanned: 1, legacyConverted: 1, rewrapped: 0, skipped: 0, failed: [] });
    expect(await svc.rewrapAllCredentials(db, keys)).toMatchObject({ scanned: 1, legacyConverted: 0, rewrapped: 0 });
    expect((await loadChatContext(db, keys, `Bearer ${prodKey}`, null)).model.apiKey).toBe('sk-legacy-v1');
    expect(await svc.countCredentialsNeedingRewrap(db, keys)).toEqual({ legacy: 0, oldKey: 0 });
  });

  it('rejects a revoked key', async () => {
    const [row] = await db.select().from(schema.publishableKeys).where(eq(schema.publishableKeys.publicToken, devKey));
    await svc.revokeKey(db, actor, row!.id);
    await expectChatError(loadChatContext(db, keys, `Bearer ${devKey}`, 'https://dev.example'), 401, /revoked/);
  });
});
