/**
 * The guided setup against a real Postgres. Needs TEST_DATABASE_URL; skipped when unset.
 */
import { ForbiddenError, type Role } from '@aivoy/core';
import { schema, type Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as svc from '@/lib/services';
import { embedSnippet } from '@/lib/snippet';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 9).toString('base64') });
const CONSOLE = 'https://console.example';

describe('siteOrigins', () => {
  it.each([
    ['shop.com', ['https://shop.com', 'https://www.shop.com']],
    [' https://www.shop.com/contact?x=1 ', ['https://www.shop.com', 'https://shop.com']],
    ['https://help.shop.com', ['https://help.shop.com']],
    ['localhost:5173', ['http://localhost:5173']],
    ['http://127.0.0.1:8080/a', ['http://127.0.0.1:8080']],
    ['192.168.1.5', ['https://192.168.1.5']],
  ])('reads %s', (input, expected) => expect(svc.siteOrigins(input)).toEqual(expected));

  it.each(['', 'shop', 'javascript:alert(1)', 'ftp://shop.com', 'not a site'])('refuses %j with a message', (input) => {
    expect(() => svc.siteOrigins(input)).toThrow(svc.ServiceError);
  });
});

it('writes the snippet for the console’s own address', () => {
  expect(embedSnippet('https://chat.example/', 'pk_1')).toContain('src="https://chat.example/embed/loader.js"');
  // Visitors see sources only with v2.
  expect(embedSnippet('https://chat.example/', 'pk_1')).toContain('data-protocol="v2"');
});

describe.skipIf(!TEST_DATABASE_URL)('guided setup', () => {
  let database: Database;
  let db: Database['db'];
  let org: string;
  let otherOrg: string;
  const ids: Record<string, string> = {};
  const as = (name: string, role: Role, organizationId = org): svc.ServiceActor => ({ userId: ids[name]!, organizationId, role, label: `${name}@example.com` });
  const owner = () => as('olive', 'owner');
  const state = () => svc.setupState(db, owner(), CONSOLE);

  beforeAll(async () => {
    database = await freshDatabase('setup');
    db = database.db;
    for (const n of ['olive', 'eddie', 'otto']) ids[n] = (await svc.upsertUser(db, { provider: 'dev', subject: n, email: `${n}@example.com`, name: n })).id;
    org = (await svc.createOrganization(db, keys, { name: 'Acme', ownerUserId: ids.olive!, ownerLabel: 'olive' })).id;
    otherOrg = (await svc.createOrganization(db, keys, { name: 'Other', ownerUserId: ids.otto!, ownerLabel: 'otto' })).id;
    await db.insert(schema.memberships).values({ organizationId: org, userId: ids.eddie!, role: 'editor' });
  });
  afterAll(async () => {
    await database?.close();
  });

  it('starts with nothing done, and refuses to skip steps', async () => {
    expect(await state()).toMatchObject({ isLive: false, testKey: null, liveKey: null, draft: { model: null } });
    await expect(svc.goLive(db, owner(), ['https://shop.com'], CONSOLE)).rejects.toThrow('Try the assistant first');
    await expect(svc.previewDraft(db, owner(), CONSOLE)).rejects.toThrow(svc.ServiceError);
  });

  it('describes the assistant without touching the rest of the draft', async () => {
    await svc.createCredential(db, keys, owner(), { provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-not-real', model: 'gpt-4o-mini', baseUrl: null });
    await svc.saveDraft(db, owner(), { name: 'Old', greeting: null, systemPrompt: null, suggestedPrompts: ['Hello?'], providerCredentialId: null, avatarUrl: 'https://a.example/a.png', theme: { accent: '#112233' } });
    await svc.describeAssistant(db, owner(), { name: 'Juniper', greeting: 'Hi', systemPrompt: 'Be kind' });
    expect(await svc.getDraft(db, org)).toMatchObject({ name: 'Juniper', greeting: 'Hi', systemPrompt: 'Be kind', suggestedPrompts: ['Hello?'], avatarUrl: 'https://a.example/a.png', theme: { accent: '#112233' } });
  });

  it('tells an editor who to ask when the console has no key yet, and keeps their work', async () => {
    await expect(svc.previewDraft(db, as('eddie', 'editor'), CONSOLE)).rejects.toThrow('ask an owner or admin');
    expect((await state()).development.version).toBe(1);
  });

  it('does not take a server-to-server key for the console’s own', async () => {
    const { id } = await svc.createKey(db, owner(), { label: 'Server', environment: 'development', allowedOrigins: [], monthlyMessageCap: null });
    expect((await state()).testKey).toBeNull();
    await svc.deleteKey(db, owner(), id);
  });

  it('previews in Development only, and a repeat adds nothing', async () => {
    await svc.previewDraft(db, owner(), CONSOLE);
    await svc.previewDraft(db, owner(), CONSOLE);
    const s = await state();
    expect(s).toMatchObject({ isLive: false, development: { version: 1, unpublishedChanges: false }, production: { version: null } });
    expect(s.testKey?.allowedOrigins).toEqual([CONSOLE]);
    expect(await svc.listKeys(db, owner())).toHaveLength(1);
  });

  it('lets an editor preview once a key exists, but not go live', async () => {
    await svc.describeAssistant(db, as('eddie', 'editor'), { name: 'Juniper', greeting: 'Hello', systemPrompt: 'Be kind' });
    await svc.previewDraft(db, as('eddie', 'editor'), CONSOLE);
    expect((await state()).development.version).toBe(2);
    await expect(svc.goLive(db, as('eddie', 'editor'), ['https://shop.com'], CONSOLE)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await state()).isLive).toBe(false);
  });

  it('goes live with the tested version and a key for the site, and a repeat adds nothing', async () => {
    await svc.goLive(db, owner(), svc.siteOrigins('shop.com'), CONSOLE);
    await svc.goLive(db, owner(), svc.siteOrigins('shop.com'), CONSOLE);
    const s = await state();
    expect(s).toMatchObject({ isLive: true, production: { version: 2 }, liveKey: { label: 'shop.com', allowedOrigins: ['https://shop.com', 'https://www.shop.com', CONSOLE] } });
    expect(await svc.listKeys(db, owner())).toHaveLength(2);
  });

  it('shows another organization none of it', async () => {
    expect(await svc.setupState(db, as('otto', 'owner', otherOrg), CONSOLE)).toMatchObject({ isLive: false, testKey: null, liveKey: null, draft: { model: null } });
  });
});
