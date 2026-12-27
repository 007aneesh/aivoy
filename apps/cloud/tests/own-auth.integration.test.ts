/** The console's side of aivoy's own sign-in: limits, endpoints, outcomes. The last part needs TEST_DATABASE_URL. */
import { schema, type Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { sql } from 'drizzle-orm';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasSessionCookie, safeReturnPath } from '@/lib/auth/mode';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

vi.mock('server-only', () => ({}));
const counted = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/auth/metrics', () => ({ countSignIn: (outcome: string) => counted.push(outcome) }));
const holder = vi.hoisted(() => ({ container: null as unknown }));
vi.mock('@/lib/container', () => ({ getContainer: () => holder.container }));

const { addressGroup, EMAIL_PER_MINUTE, IP_PER_MINUTE, outcomeOf, serveAuth } = await import('@/lib/auth/own');
vi.stubEnv('AIVOY_AUTH_PROVIDER', 'aivoy');
const { default: middleware } = await import('../middleware');
const { GET } = await import('@/app/api/auth/[...path]/route');

describe('safeReturnPath', () => {
  it.each(['/dashboard/tools?tab=1', '/invite/inv_a-B_9'])('keeps %s', (p) => expect(safeReturnPath(p)).toBe(p));
  it.each([null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)', '/api/auth/sign-out'])('replaces %j', (p) => expect(safeReturnPath(p)).toBe('/dashboard'));
});

describe('addressGroup', () => {
  it.each([
    ['203.0.113.9', '203.0.113.9'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::ffff:203.0.113.9', '::ffff:203.0.113.9'],
    [null, 'unknown'],
  ])('%s is %s', (ip, group) => expect(addressGroup(ip)).toBe(group));
});

describe('outcomeOf', () => {
  const to = (location: string) => outcomeOf(new Response(null, { status: 302, headers: { location } }));
  it('tells a refusal from a fault', () => {
    expect(to('/dashboard')).toBe('ok');
    expect(to('/sign-in?error=access_denied')).toBe('refused');
    expect(to('/sign-in?error=SIGNUP_DISABLED&error_description=x')).toBe('refused');
    expect(to('/sign-in?error=invalid_code')).toBe('error');
    expect(to('/sign-in?error=internal_server_error')).toBe('error');
    expect(outcomeOf(new Response(null, { status: 401 }))).toBe('refused');
    expect(outcomeOf(new Response(null, { status: 500 }))).toBe('error');
  });
});

describe('middleware', () => {
  const send = async (path: string, cookie = '') =>
    (await middleware(new NextRequest(`https://console.test${path}`, { headers: { cookie } }), { waitUntil() {} } as unknown as NextFetchEvent)) as Response;

  it('sends signed-out visitors to sign in, and back', async () => {
    const res = await send('/dashboard/tools?tab=1');
    expect(res.headers.get('location')).toBe('https://console.test/sign-in?next=%2Fdashboard%2Ftools%3Ftab%3D1');
    expect((await send('/dashboard', '__Secure-aivoy.session_token=x')).headers.get('x-middleware-next')).toBe('1');
    expect((await send('/')).headers.get('x-middleware-next')).toBe('1');
  });

  it('keeps an invite for sign-up, where scripts cannot read it', async () => {
    const cookie = (await send('/invite/inv_abc')).headers.get('set-cookie')!;
    expect(cookie).toMatch(/^aivoy_invite=inv_abc;/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/api\/auth/i);
    expect((await send('/dashboard')).headers.get('set-cookie')).toBeNull();
  });

  it('reads only its own cookies', () => {
    expect(hasSessionCookie(new Map([['aivoy.session_token', 1]]))).toBe(true);
    expect(hasSessionCookie(new Map([['__session', 1]]))).toBe(false);
  });
});

it('does not exist while another provider is active', async () => {
  vi.stubEnv('AIVOY_AUTH_PROVIDER', 'clerk');
  expect((await GET(new Request('https://console.test/api/auth/callback/github'))).status).toBe(404);
  vi.stubEnv('AIVOY_AUTH_PROVIDER', 'aivoy');
});

describe.skipIf(!TEST_DATABASE_URL)('serveAuth', () => {
  let database: Database;
  const errors: unknown[] = [];
  const PASSWORD = 'correct horse battery';
  const masterKey = Buffer.alloc(32, 5).toString('base64');
  let ip = 0;
  // The first address is what a visitor can make up; the last is what the proxy adds.
  const post = (path: string, body: unknown, { from = `198.51.100.${++ip}`, cookie = '' } = {}) =>
    serveAuth(
      new Request(`https://console.test/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://console.test', 'x-forwarded-for': `6.6.6.${++ip}, ${from}`, cookie },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  beforeAll(async () => {
    database = await freshDatabase('ownauth');
    const [row] = await database.db.execute<{ name: string }>(sql`select current_database() as name`);
    const target = new URL(TEST_DATABASE_URL!);
    target.pathname = `/${row!.name}`;
    holder.container = {
      config: {
        auth: { provider: 'aivoy', password: 'true', signUp: 'invite', signUpEmails: [] },
        database: { url: target.toString(), ssl: 'auto' },
        secrets: { masterKey },
        app: { publicUrl: 'https://console.test' },
        runtime: { trustProxy: 1 },
      },
      database,
      db: database.db,
      logger: { error: (...e: unknown[]) => errors.push(e), warn() {}, info() {} },
    };
  });
  afterAll(async () => {
    await (globalThis as unknown as { __aivoyAuth?: { auth: { close(): Promise<void> } } }).__aivoyAuth?.auth.close();
    await database?.close();
  });

  it('lets a new person in only through an open invite from the members page', async () => {
    const user = await svc.upsertUser(database.db, { provider: 'dev', subject: 'owner', email: 'o@example.com', name: null });
    const org = await svc.createOrganization(database.db, new LocalKeyProvider({ masterKey }), { name: 'Org', ownerUserId: user.id, ownerLabel: 'o' });
    const actor = { userId: user.id, organizationId: org.id, role: 'owner', label: 'o' } as svc.ServiceActor;
    const invite = await svc.createInvite(database.db, actor, 'editor');
    const signUp = (email: string, token: string) => post('/sign-up/email', { email, password: PASSWORD, name: 'Ada' }, { cookie: `aivoy_invite=${token}` });
    expect((await signUp('ada@example.com', 'inv_made_up')).status).toBe(403);
    expect((await signUp('ada@example.com', invite.token)).status).toBe(200);
    await svc.revokeInvite(database.db, actor, invite.id);
    expect((await signUp('late@example.com', invite.token)).status).toBe(403);
    expect(await database.db.select().from(schema.authUsers)).toHaveLength(1);
  });

  it('stops guessing one account from many addresses', async () => {
    const statuses = [];
    for (let i = 0; i < EMAIL_PER_MINUTE + 1; i++) statuses.push((await post('/sign-in/email', { email: i % 2 ? 'Target@example.com' : 'target@example.com', password: `wrong password ${i}` })).status);
    expect(statuses).toEqual([...Array<number>(EMAIL_PER_MINUTE).fill(401), 429]);
    // Someone else is not held up.
    expect((await post('/sign-in/email', { email: 'ada@example.com', password: PASSWORD })).status).toBe(200);
  });

  it('stops one address trying many accounts, whatever it claims to be', async () => {
    const answers = [];
    for (let i = 0; i < IP_PER_MINUTE + 3; i++) answers.push(await post('/sign-in/social', { provider: 'none' }, { from: '203.0.113.7' }));
    const refused = answers.filter((r) => r.status === 429);
    expect(refused.length).toBeGreaterThan(0);
    expect(answers.slice(0, IP_PER_MINUTE).map((r) => r.status)).not.toContain(429);
    expect(Number(refused[0]!.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('refuses what the console does not use, and what is not JSON', async () => {
    counted.length = 0;
    expect((await post('/update-user', { name: 'x' })).status).toBe(404);
    expect((await post('/request-password-reset', { email: 'ada@example.com' })).status).toBe(404);
    expect(counted).toEqual([]);
    expect((await post('/sign-in/email', '{')).status).toBe(400);
    expect((await post('/sign-in/email', { email: 'a@example.com', password: 'x'.repeat(20_000) })).status).toBe(413);
  });

  it('counts how requests end, and reports a broken database without details', async () => {
    counted.length = 0;
    const attempt = () => post('/sign-in/email', { email: 'counted@example.com', password: 'wrong wrong wrong' });
    await attempt();
    expect(counted).toEqual(['refused']);
    for (const table of ['rate_limit_buckets', 'auth_users']) {
      await database.db.execute(sql.raw(`alter table ${table} rename to gone`));
      const res = await attempt();
      await database.db.execute(sql.raw(`alter table gone rename to ${table}`));
      expect(res.status, table).toBeGreaterThanOrEqual(500);
      expect(await res.text()).not.toContain(table);
      expect(counted.at(-1), table).toBe('error');
    }
    expect(errors).not.toHaveLength(0);
  });
});
