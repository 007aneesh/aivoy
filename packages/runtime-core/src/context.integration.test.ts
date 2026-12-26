import { schema, type Database } from '@aivoy/db';
import { credentialAad, encryptSecret, sealWebhookSecret } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContextLoader, RuntimeError } from './context';
import { freshDatabase, seedPublished, TEST_DATABASE_URL, testKeys } from './test-support';

describe.skipIf(!TEST_DATABASE_URL)('ContextLoader', () => {
  let database: Database;
  beforeAll(async () => {
    ({ database } = await freshDatabase('context'));
  });
  afterAll(async () => {
    await database?.close();
  });

  const loader = () => new ContextLoader(database.db, testKeys);

  it('refuses browser requests on a server-only key and allows server requests', async () => {
    const seeded = await seedPublished(database, { allowedOrigins: [] });
    const l = loader();
    await expect(l.byToken(seeded.key.publicToken, 'https://anywhere.example')).rejects.toMatchObject({ code: 'origin_not_allowed', status: 403 });
    await expect(l.byToken(seeded.key.publicToken, null)).resolves.toMatchObject({ key: { id: seeded.key.id } });
  });

  it('requires a listed origin on a browser key', async () => {
    const seeded = await seedPublished(database);
    const l = loader();
    await expect(l.byToken(seeded.key.publicToken, 'https://shop.example')).resolves.toBeTruthy();
    await expect(l.byToken(seeded.key.publicToken, 'https://evil.example')).rejects.toMatchObject({ code: 'origin_not_allowed' });
    await expect(l.byToken(seeded.key.publicToken, null)).rejects.toMatchObject({ code: 'origin_not_allowed' });
    await expect(l.byToken('pk_unknown', null)).rejects.toMatchObject({ code: 'invalid_session', status: 401 });
  });

  it('keeps serving a cached key until its invalidation arrives, then sees the revocation', async () => {
    const seeded = await seedPublished(database);
    const l = loader();
    await l.byId(seeded.key.id, seeded.organization.id);
    await database.db.update(schema.publishableKeys).set({ revokedAt: new Date() }).where(eq(schema.publishableKeys.id, seeded.key.id));
    await expect(l.byId(seeded.key.id, seeded.organization.id)).resolves.toBeTruthy();
    await expect(l.byToken(seeded.key.publicToken, 'https://shop.example')).resolves.toBeTruthy();
    l.invalidate({ type: 'key', id: seeded.key.id });
    await expect(l.byId(seeded.key.id, seeded.organization.id)).rejects.toBeInstanceOf(RuntimeError);
    await expect(l.byToken(seeded.key.publicToken, 'https://shop.example')).rejects.toMatchObject({ code: 'invalid_session' });
  });

  it('does not let a session use another organization\'s key id', async () => {
    const seeded = await seedPublished(database);
    const l = loader();
    await expect(l.byId(seeded.key.id, crypto.randomUUID())).rejects.toMatchObject({ code: 'invalid_session' });
  });

  it('serves the cached release until the environment is invalidated', async () => {
    const seeded = await seedPublished(database);
    const l = loader();
    const key = await l.byId(seeded.key.id, seeded.organization.id);
    expect((await l.chatContext(key)).snapshot.persona.name).toBe('Version one');
    await seeded.publish('Version two');
    expect((await l.chatContext(key)).snapshot.persona.name).toBe('Version one');
    l.invalidate({ type: 'env', id: seeded.environment.id });
    const after = await l.chatContext(key);
    expect(after.snapshot.persona.name).toBe('Version two');
    expect(after.release.version).toBe(2);
  });

  it('opens the webhook secret only for chats that have tools, encrypted or not yet', async () => {
    const seeded = await seedPublished(database);
    const orgId = seeded.organization.id;
    const l = new ContextLoader(database.db, testKeys, { cache: false });
    const context = async (opts = {}) => l.chatContext(await l.byId(seeded.key.id, orgId), opts);
    expect((await context()).webhookSecret).toBeNull();

    const tool = { id: crypto.randomUUID(), name: 'lookup', description: 'x', inputSchema: {}, webhookUrl: 'https://h.example/x', renderAs: null };
    await seeded.publish('With a tool', [tool]);
    expect((await context()).webhookSecret).toBe(seeded.organization.webhookSigningSecret);
    await database.db.update(schema.organizations).set(await sealWebhookSecret(testKeys, orgId, 'whsec_new')).where(eq(schema.organizations.id, orgId));
    expect((await context()).webhookSecret).toBe('whsec_new');
    expect((await context({ decrypt: false })).webhookSecret).toBeNull();
  });

  it('caches the decrypted credential until the credential is invalidated', async () => {
    const seeded = await seedPublished(database, { apiKey: 'sk-before' });
    const l = loader();
    const key = await l.byId(seeded.key.id, seeded.organization.id);
    expect((await l.chatContext(key)).model.apiKey).toBe('sk-before');
    const sealed = await encryptSecret(testKeys, 'sk-after', credentialAad(seeded.organization.id));
    await database.db
      .update(schema.providerCredentials)
      .set({ encryptedKey: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyProvider: sealed.keyProvider, keyId: sealed.keyId })
      .where(eq(schema.providerCredentials.id, seeded.credential.id));
    expect((await l.chatContext(key)).model.apiKey).toBe('sk-before');
    l.invalidate({ type: 'cred', id: seeded.credential.id });
    expect((await l.chatContext(key)).model.apiKey).toBe('sk-after');
  });

  it('picks up organization limits after an organization invalidation', async () => {
    const seeded = await seedPublished(database);
    const l = loader();
    expect((await l.byId(seeded.key.id, seeded.organization.id)).limits).toBeNull();
    await database.db.insert(schema.organizationLimits).values({ organizationId: seeded.organization.id, concurrentRuns: 3 });
    l.invalidate({ type: 'org', id: seeded.organization.id });
    expect((await l.byId(seeded.key.id, seeded.organization.id)).limits).toMatchObject({ concurrentRuns: 3 });
  });

  it('without caching, reads every change at once', async () => {
    const seeded = await seedPublished(database);
    const l = new ContextLoader(database.db, testKeys, { cache: false });
    const key = await l.byId(seeded.key.id, seeded.organization.id);
    await l.chatContext(key);
    await seeded.publish('Version two');
    expect((await l.chatContext(key)).snapshot.persona.name).toBe('Version two');
  });
});
