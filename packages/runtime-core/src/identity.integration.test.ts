import { schema, type Database } from '@aivoy/db';
import { eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityVerifier } from './identity';
import { publicSessionId, SessionStore } from './sessions';
import { RunStore } from './store';
import { freshDatabase, seedIdentityKey, seedPublished, testKeys, TEST_DATABASE_URL } from './test-support';

const enc = (s: string) => new TextEncoder().encode(s);

describe.skipIf(!TEST_DATABASE_URL)('IdentityVerifier', () => {
  let database: Database;
  let seeded: Awaited<ReturnType<typeof seedPublished>>;
  let key: Awaited<ReturnType<typeof seedIdentityKey>>;
  let now = Date.now();
  const reasons: string[] = [];
  let verifier: IdentityVerifier;

  beforeAll(async () => {
    ({ database } = await freshDatabase('identity'));
    seeded = await seedPublished(database);
    key = await seedIdentityKey(database, { organizationId: seeded.organization.id, environmentId: seeded.environment.id });
    verifier = new IdentityVerifier(database.db, testKeys, () => now, (r) => reasons.push(r));
  });
  afterAll(async () => {
    await database?.close();
  });

  /** Signs as a customer's backend would, with `jsonwebtoken` or `jose` and the copied secret. */
  const sign = (claims: Record<string, unknown>, opts: { kid?: string | null; secret?: string; exp?: number; alg?: string } = {}) => {
    const iat = Math.floor(now / 1000);
    const jwt = new SignJWT(claims).setProtectedHeader({ alg: opts.alg ?? 'HS256', ...(opts.kid === null ? {} : { kid: opts.kid ?? key.kid }) }).setIssuedAt(iat);
    if (opts.exp !== 0) jwt.setExpirationTime(opts.exp ?? iat + 600);
    return jwt.sign(enc(opts.secret ?? key.secret));
  };

  it('returns the end user a valid token describes', async () => {
    const token = await sign({ sub: 'cust-42', email: 'a@shop.example', name: 'Asha', attributes: { plan: 'gold' } });
    expect(await verifier.verify(token, seeded.environment.id)).toEqual({ externalId: 'cust-42', email: 'a@shop.example', name: 'Asha', attributes: { plan: 'gold' } });
    // `last_used_at` is written in the background when the key loads.
    await new Promise((r) => setTimeout(r, 100));
    const [after] = await database.db.select().from(schema.identitySigningKeys).where(eq(schema.identitySigningKeys.id, key.row.id));
    expect(after!.lastUsedAt).not.toBeNull();
  });

  it('refuses every way a token can be wrong, with one public error', async () => {
    const iat = Math.floor(now / 1000);
    const other = await seedPublished(database);
    const cases: [string, Promise<string>, string][] = [
      ['wrong secret', sign({ sub: 'u' }, { secret: 'isk_not-the-secret' }), 'signature_or_claims'],
      ['no kid', sign({ sub: 'u' }, { kid: null }), 'kid_missing'],
      ['unknown kid', sign({ sub: 'u' }, { kid: 'ik_unknown' }), 'kid_unknown'],
      ['expired', sign({ sub: 'u' }, { exp: iat - 120 }), 'signature_or_claims'],
      ['no exp', sign({ sub: 'u' }, { exp: 0 }), 'signature_or_claims'],
      ['no sub', sign({}), 'signature_or_claims'],
      ['lives too long', sign({ sub: 'u' }, { exp: iat + 3 * 24 * 3600 }), 'lifetime'],
      ['HS512', sign({ sub: 'u' }, { alg: 'HS512' }), 'algorithm'],
      ['attributes not an object', sign({ sub: 'u', attributes: [1] }), 'claims'],
      ['attributes too big', sign({ sub: 'u', attributes: { blob: 'x'.repeat(5000) } }), 'attributes_size'],
      ['email not a string', sign({ sub: 'u', email: 5 }), 'claims'],
      ['garbage', Promise.resolve('not.a.jwt'), 'malformed'],
    ];
    for (const [label, token, reason] of cases) {
      reasons.length = 0;
      await expect(verifier.verify(await token, seeded.environment.id), label).rejects.toMatchObject({ code: 'identity_invalid', status: 401 });
      expect(reasons, label).toEqual([reason]);
    }
    // A valid token for another environment's key is refused too.
    reasons.length = 0;
    await expect(verifier.verify(await sign({ sub: 'u' }), other.environment.id)).rejects.toMatchObject({ code: 'identity_invalid' });
    expect(reasons).toEqual(['kid_unknown']);
  });

  it('stops accepting a revoked key once its environment is invalidated', async () => {
    const extra = await seedIdentityKey(database, { organizationId: seeded.organization.id, environmentId: seeded.environment.id });
    const token = await sign({ sub: 'u' }, { kid: extra.kid, secret: extra.secret });
    await verifier.verify(token, seeded.environment.id);
    await database.db.update(schema.identitySigningKeys).set({ revokedAt: new Date() }).where(eq(schema.identitySigningKeys.id, extra.row.id));
    // Cached until the console's `ikey:<environment>` invalidation arrives.
    await verifier.verify(token, seeded.environment.id);
    verifier.invalidate(seeded.environment.id);
    await expect(verifier.verify(token, seeded.environment.id)).rejects.toMatchObject({ code: 'identity_invalid' });
    // The other key in the environment keeps working: rotation has no gap.
    await verifier.verify(await sign({ sub: 'u' }), seeded.environment.id);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('SessionStore', () => {
  let database: Database;
  let seeded: Awaited<ReturnType<typeof seedPublished>>;
  let sessions: SessionStore;
  let store: RunStore;
  beforeAll(async () => {
    ({ database } = await freshDatabase('sessions'));
    seeded = await seedPublished(database);
    sessions = new SessionStore(database.db);
    store = new RunStore(database.db);
  });
  afterAll(async () => {
    await database?.close();
  });

  const at = () => ({ organizationId: seeded.organization.id, environmentId: seeded.environment.id, keyId: seeded.key.id });
  const newSession = (endUserId: string | null = null) => sessions.create({ ...at(), origin: null, endUserId, maxHours: 24 });
  const user = (externalId: string) => sessions.upsertEndUser({ organizationId: seeded.organization.id, environmentId: seeded.environment.id }, { externalId, email: null, name: null, attributes: {} });

  it('counts messages atomically up to the cap', async () => {
    const s = await newSession();
    const results = await Promise.all(Array.from({ length: 8 }, () => sessions.countMessage(s.id, 5)));
    expect(results.filter((r) => r === 'ok')).toHaveLength(5);
    expect(results.filter((r) => r === 'session_cap')).toHaveLength(3);
    expect((await sessions.get(s.id))!.messageCount).toBe(5);
  });

  it('reports ended sessions: revoked, past expiry or missing', async () => {
    const revoked = await newSession();
    await database.db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, revoked.id));
    const expired = await newSession();
    await database.db.update(schema.sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.sessions.id, expired.id));
    expect(await sessions.countMessage(revoked.id, 5)).toBe('ended');
    expect(await sessions.countMessage(expired.id, 5)).toBe('ended');
    expect(await sessions.countMessage(crypto.randomUUID(), 5)).toBe('ended');
  });

  it('updates an end user on each sign-in, keyed by environment and external id', async () => {
    const a = await user('cust-1');
    const b = await sessions.upsertEndUser({ organizationId: seeded.organization.id, environmentId: seeded.environment.id }, { externalId: 'cust-1', email: 'new@x', name: 'N', attributes: { k: 1 } });
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ email: 'new@x', name: 'N', attributes: { k: 1 } });
  });

  it('attaches a signed-in visitor to an anonymous session and its conversations, once', async () => {
    const s = await newSession();
    const convo = await store.createConversation({ ...at(), sessionId: publicSessionId(s.id) });
    const u = await user('cust-2');
    expect(await sessions.attachEndUser(s.id, u.id)).toBe(true);
    expect(await sessions.attachEndUser(s.id, u.id)).toBe(true);
    const intruder = await user('cust-3');
    expect(await sessions.attachEndUser(s.id, intruder.id)).toBe(false);
    expect((await store.getConversation(convo.id, { sessionId: 'ses_elsewhere', endUserId: u.id }))?.id).toBe(convo.id);
    expect(await store.getConversation(convo.id, { sessionId: 'ses_elsewhere', endUserId: intruder.id })).toBeNull();
  });

  it('lists an end user conversations across sessions, and only the session own when anonymous', async () => {
    const u = await user('cust-4');
    const first = await newSession(u.id);
    const second = await newSession(u.id);
    const anon = await newSession();
    const c1 = await store.createConversation({ ...at(), sessionId: publicSessionId(first.id), endUserId: u.id });
    const c2 = await store.createConversation({ ...at(), sessionId: publicSessionId(second.id), endUserId: u.id });
    const c3 = await store.createConversation({ ...at(), sessionId: publicSessionId(anon.id) });
    const mine = await sessions.listConversations({ sessionId: publicSessionId(second.id), endUserId: u.id });
    expect(mine.map((c) => c.id).sort()).toEqual([c1.id, c2.id].sort());
    expect((await sessions.listConversations({ sessionId: publicSessionId(anon.id), endUserId: null })).map((c) => c.id)).toEqual([c3.id]);
  });
});
