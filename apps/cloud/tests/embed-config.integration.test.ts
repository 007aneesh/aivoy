/**
 * The console answers the widget's config itself, with no runtime running.
 * Needs TEST_DATABASE_URL; skipped when unset.
 */
import { type Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 4).toString('base64') });
const error = vi.fn();
let db: Database['db'];
vi.mock('@/lib/container', () => ({ getContainer: () => ({ db, keys, logger: { error } }) }));
const { GET } = await import('@/app/embed/v1/config/route');

const ORIGIN = 'https://shop.example';
const get = (token: string | null, origin = ORIGIN) => GET(new Request('http://console.test/embed/v1/config', { headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }));

describe.skipIf(!TEST_DATABASE_URL)('GET /embed/v1/config', () => {
  let database: Database;
  let actor: svc.ServiceActor;
  let pk: string;

  beforeAll(async () => {
    database = await freshDatabase('embedcfg');
    db = database.db;
    const user = await svc.upsertUser(db, { provider: 'dev', subject: 'owner', email: 'owner@example.com', name: null });
    const org = await svc.createOrganization(db, keys, { name: 'Shop', ownerUserId: user.id, ownerLabel: 'owner@example.com' });
    actor = { userId: user.id, organizationId: org.id, role: 'owner', label: 'owner@example.com' };
    await svc.createCredential(db, keys, actor, { provider: 'anthropic', label: 'main', apiKey: 'sk-ant-live-key', model: 'claude-x', baseUrl: null });
    pk = (await svc.createKey(db, actor, { label: 'dev', environment: 'development', allowedOrigins: [ORIGIN], monthlyMessageCap: null })).publicToken;
  });
  afterAll(async () => {
    await database?.close();
  });

  it('refuses as the runtime does: no key, wrong origin, nothing published', async () => {
    const none = await get(null);
    expect([none.status, await none.json()]).toEqual([401, { error: 'Missing or malformed Authorization header' }]);
    const evil = await get(pk, 'https://evil.example');
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBe('https://evil.example');
    expect((await get(pk)).status).toBe(409);
  });

  it('serves the published settings and nothing private', async () => {
    await svc.saveDraft(db, actor, { name: 'Bot', greeting: 'Hi', systemPrompt: 'SECRET INSTRUCTIONS', suggestedPrompts: ['Prices?'], providerCredentialId: null, avatarUrl: null, theme: {} });
    await svc.publish(db, actor, 'development');
    const res = await get(pk);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ assistant: { name: 'Bot', greeting: 'Hi', suggestedPrompts: ['Prices?'] }, release: { environment: 'development', version: 1 } });
    expect(text).not.toMatch(/SECRET|sk-ant/);
  });

  it('hides and logs an unexpected failure', async () => {
    const saved = db;
    db = {} as Database['db'];
    const res = await get(pk);
    db = saved;
    expect([res.status, await res.json()]).toEqual([500, { error: 'Internal error' }]);
    expect(error).toHaveBeenCalledWith('embed.config_failed', expect.anything());
  });
});
