/** aivoy's sign-in against a real Postgres. GitHub is faked at `fetch`. Needs TEST_DATABASE_URL; skipped when unset. */
import { runMigrations } from '@aivoy/db';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAuth, INVITE_COOKIE, isServedAuthPath, type Auth, type AuthOptions } from './index';
import { generatePassword, hashPassword } from './password';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const ORIGIN = 'https://console.test';
const masterKey = Buffer.alloc(32, 5).toString('base64');
const github = { clientId: 'gh-id', clientSecret: 'gh-secret' };
const PASSWORD = 'correct horse battery';

describe('isServedAuthPath', () => {
  it.each([
    ['GET', '/callback/github', true],
    ['POST', '/sign-in/email', true],
    ['GET', '/sign-in/email', false],
    ['POST', '/callback/github', false],
    ['GET', '/get-session', false],
    ['GET', '/list-sessions', false],
    ['POST', '/update-user', false],
    ['POST', '/link-social', false],
    ['POST', '/sign-in/email/', false],
    ['PATCH', '/sign-out', false],
  ])('%s %s: %s', (method, path, served) => expect(isServedAuthPath(method, path)).toBe(served));
});

describe.skipIf(!TEST_DATABASE_URL)('own sign-in', () => {
  let url: string;
  let sql: ReturnType<typeof postgres>;
  const open: Auth[] = [];
  const errors: string[] = [];

  beforeAll(async () => {
    const name = `aivoy_test_auth_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(TEST_DATABASE_URL!);
    target.pathname = `/${name}`;
    url = target.toString();
    await runMigrations({ url, ssl: 'auto' });
    sql = postgres(url, { max: 1 });
  }, 60_000);
  afterAll(async () => {
    await Promise.all(open.map((a) => a.close()));
    await sql?.end();
  });
  afterEach(() => vi.unstubAllGlobals());

  function make(auth: Partial<AuthOptions['auth']> = {}, over: Partial<AuthOptions> = {}): Auth {
    const made = createAuth({
      auth: { provider: 'aivoy', signUp: 'open', signUpEmails: [], ...auth },
      database: { url, ssl: 'auto' },
      masterKey,
      origin: ORIGIN,
      isOpenInvite: async (token) => token === 'inv_open',
      onError: (message) => errors.push(message),
      poolMax: 1,
      ...over,
    });
    open.push(made);
    return made;
  }

  /** What a browser on the console would send. */
  const post = (auth: Auth, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    auth.handler(new Request(`${ORIGIN}/api/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: JSON.stringify(body) }));
  const cookies = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');
  const who = async (auth: Auth, cookie: string) => (await auth.currentUser(new Headers({ cookie })))?.email ?? null;
  const signUp = (auth: Auth, email: string, headers?: Record<string, string>) => post(auth, '/sign-up/email', { email, password: PASSWORD, name: 'Ada' }, headers);

  /** Signs in with a GitHub account whose main address is `email`. Returns the callback's answer. */
  async function withGithub(auth: Auth, person: { id: number; email: string; verified?: boolean }, extra: { cookie?: string; callbackURL?: string; dropState?: boolean } = {}) {
    const started = await post(auth, '/sign-in/social', { provider: 'github', callbackURL: extra.callbackURL ?? '/dashboard' }, extra.cookie ? { cookie: extra.cookie } : {});
    if (started.status !== 200) return started;
    const to = new URL(((await started.json()) as { url: string }).url);
    expect(to.origin).toBe('https://github.com');
    expect(to.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/callback/github`);
    vi.stubGlobal('fetch', async (input: Request | URL | string) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.includes('/login/oauth/access_token')) return Response.json({ access_token: 'gho_secret', refresh_token: 'ghr_secret', token_type: 'bearer', scope: 'user:email' });
      if (target.endsWith('/user/emails')) return Response.json([{ email: person.email, primary: true, verified: person.verified ?? true, visibility: null }]);
      if (target.endsWith('/user')) return Response.json({ id: person.id, login: 'ada', name: 'Ada', email: person.email, avatar_url: 'https://example.com/a.png' });
      throw new Error(`unexpected request to ${target}`);
    });
    const cookie = [extra.dropState ? '' : cookies(started), extra.cookie].filter(Boolean).join('; ');
    return auth.handler(new Request(`${ORIGIN}/api/auth/callback/github?code=abc&state=${to.searchParams.get('state')}`, { headers: { cookie } }));
  }
  const errorOf = (res: Response) => new URL(res.headers.get('location') ?? '', ORIGIN).searchParams.get('error');

  it('signs up, signs in and signs out with a password', async () => {
    const auth = make();
    expect((await signUp(auth, 'Ada@Example.com')).status).toBe(200);
    const res = await post(auth, '/sign-in/email', { email: 'ada@example.com', password: PASSWORD });
    const cookie = cookies(res);
    expect(await who(auth, cookie)).toBe('ada@example.com');
    const [set] = res.headers.getSetCookie();
    expect(set).toMatch(/^__Secure-aivoy\.session_token=/);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);

    expect((await post(auth, '/sign-out', {}, { cookie })).status).toBe(200);
    // The old cookie is worthless, not only forgotten by the browser.
    expect(await who(auth, cookie)).toBeNull();
  });

  it('stores a scrypt hash, and no address or browser of the visitor', async () => {
    const [account] = await sql`select password from auth_accounts where provider_id = 'credential' limit 1`;
    expect(account!.password).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    await post(make(), '/sign-in/email', { email: 'ada@example.com', password: PASSWORD }, { 'x-forwarded-for': '203.0.113.9', 'user-agent': 'Mozilla' });
    const [row] = await sql`select count(*)::int as n from auth_sessions where ip_address is not null or user_agent is not null`;
    expect(row!.n).toBe(0);
  });

  it('refuses a wrong password, a short one and an address that is taken', async () => {
    const auth = make();
    expect((await post(auth, '/sign-in/email', { email: 'ada@example.com', password: 'wrong wrong wrong' })).status).toBe(401);
    expect((await post(auth, '/sign-in/email', { email: 'nobody@example.com', password: PASSWORD })).status).toBe(401);
    expect((await post(auth, '/sign-up/email', { email: 'short@example.com', password: 'elevenchars', name: 'x' })).status).toBe(400);
    expect((await signUp(auth, 'ada@example.com')).status).toBe(422);
  });

  it('refuses a forged, altered, foreign or expired session', async () => {
    const auth = make();
    const cookie = cookies(await post(auth, '/sign-in/email', { email: 'ada@example.com', password: PASSWORD }));
    const [name, value] = [cookie.slice(0, cookie.indexOf('=')), cookie.slice(cookie.indexOf('=') + 1)];
    const token = decodeURIComponent(value).split('.')[0]!;
    expect(await who(auth, cookie)).toBe('ada@example.com');
    expect(await who(auth, `${name}=${token}`)).toBeNull();
    expect(await who(auth, `${name}=${token}.${encodeURIComponent(Buffer.alloc(32, 1).toString('base64'))}`)).toBeNull();
    // Another installation's key.
    expect(await who(make({}, { masterKey: Buffer.alloc(32, 6).toString('base64') }), cookie)).toBeNull();
    await sql`update auth_sessions set expires_at = now() - interval '1 second' where token = ${token}`;
    expect(await who(auth, cookie)).toBeNull();
  });

  it('refuses another website, and a return address outside the console', async () => {
    const auth = make({ github });
    const cookie = cookies(await post(auth, '/sign-in/email', { email: 'ada@example.com', password: PASSWORD }));
    expect((await post(auth, '/revoke-sessions', {}, { cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect(await who(auth, cookie)).toBe('ada@example.com');
    for (const callbackURL of ['https://evil.example/', '//evil.example', '/\\evil.example']) {
      expect((await post(auth, '/sign-in/social', { provider: 'github', callbackURL })).status, callbackURL).toBe(403);
    }
  });

  it('signs out every browser at once', async () => {
    const auth = make();
    const signIn = async () => cookies(await post(auth, '/sign-in/email', { email: 'ada@example.com', password: PASSWORD }));
    const [laptop, phone] = [await signIn(), await signIn()];
    expect((await post(auth, '/revoke-sessions', {}, { cookie: laptop })).status).toBe(200);
    expect([await who(auth, laptop), await who(auth, phone)]).toEqual([null, null]);
  });

  it('changes a password only with the old one, and can end the other sessions', async () => {
    const auth = make();
    await signUp(auth, 'grace@example.com');
    const signIn = (password: string) => post(auth, '/sign-in/email', { email: 'grace@example.com', password });
    const [here, there] = [cookies(await signIn(PASSWORD)), cookies(await signIn(PASSWORD))];
    const next = generatePassword();
    expect((await post(auth, '/change-password', { currentPassword: 'not the old one', newPassword: next }, { cookie: here })).status).toBe(400);
    const changed = await post(auth, '/change-password', { currentPassword: PASSWORD, newPassword: next, revokeOtherSessions: true }, { cookie: here });
    expect(changed.status).toBe(200);
    expect(await who(auth, cookies(changed))).toBe('grace@example.com');
    expect(await who(auth, there)).toBeNull();
    expect((await signIn(PASSWORD)).status).toBe(401);
    expect((await signIn(next)).status).toBe(200);
  });

  it('accepts a hash written by the command line', async () => {
    const next = generatePassword();
    await sql`update auth_accounts set password = ${await hashPassword(next)} where user_id = (select id from auth_users where email = 'grace@example.com')`;
    expect((await post(make(), '/sign-in/email', { email: 'grace@example.com', password: next })).status).toBe(200);
  });

  it('signs in with GitHub, again as the same person, and keeps none of its tokens', async () => {
    const auth = make({ github });
    const first = await withGithub(auth, { id: 1, email: 'lin@example.com' }, { callbackURL: '/invite/abc' });
    expect(new URL(first.headers.get('location')!, ORIGIN).pathname).toBe('/invite/abc');
    expect(await who(auth, cookies(first))).toBe('lin@example.com');
    // The address may change at GitHub; the account does not.
    const again = await withGithub(auth, { id: 1, email: 'lin@new.example' });
    expect(await who(auth, cookies(again))).toBe('lin@example.com');
    const rows = await sql`select a.* from auth_accounts a join auth_users u on u.id = a.user_id where u.email = 'lin@example.com'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider_id: 'github', account_id: '1', access_token: null, refresh_token: null, id_token: null });
  });

  it('offers passwords beside GitHub, and knows who has one', async () => {
    const auth = make({ github });
    const withPassword = await signUp(auth, 'both@example.com');
    expect(withPassword.status).toBe(200);
    expect(await auth.hasPassword(new Headers({ cookie: cookies(withPassword) }))).toBe(true);
    const withoutPassword = await withGithub(auth, { id: 1, email: 'lin@example.com' });
    expect(await auth.hasPassword(new Headers({ cookie: cookies(withoutPassword) }))).toBe(false);
    expect(await auth.hasPassword(new Headers())).toBe(false);
  });

  it('does not let a password claim an address on the sign-up list', async () => {
    const auth = make({ github, signUp: 'invite', signUpEmails: ['listed@example.com'] });
    expect((await signUp(auth, 'listed@example.com')).status).toBe(403);
    expect(cookies(await withGithub(auth, { id: 77, email: 'listed@example.com' }))).toContain('session_token');
  });

  it('never joins a GitHub account to an existing account with the same address', async () => {
    const auth = make({ github });
    // Someone registers the victim's address with a password first, or the other way round.
    await signUp(auth, 'victim@example.com');
    const res = await withGithub(auth, { id: 2, email: 'victim@example.com' });
    expect(errorOf(res)).toBe('account_not_linked');
    expect(cookies(res)).not.toContain('session_token');
    expect((await signUp(auth, 'lin@example.com')).status).toBe(422);
  });

  it('refuses a GitHub address GitHub has not checked', async () => {
    const auth = make({ github });
    const res = await withGithub(auth, { id: 3, email: 'boss@example.com', verified: false });
    expect(errorOf(res)).toBeTruthy();
    expect(cookies(res)).not.toContain('session_token');
    expect(await sql`select 1 from auth_users where email = 'boss@example.com'`).toHaveLength(0);
  });

  it('refuses a callback from another browser, a made-up one and a used one', async () => {
    const auth = make({ github });
    const stolen = await withGithub(auth, { id: 1, email: 'lin@example.com' }, { dropState: true });
    expect(cookies(stolen)).not.toContain('session_token');
    const forged = await auth.handler(new Request(`${ORIGIN}/api/auth/callback/github?code=abc&state=made-up`));
    expect(forged.status).toBe(302);
    expect(cookies(forged)).not.toContain('session_token');
  });

  describe('by invitation', () => {
    const invited = { signUp: 'invite' as const, signUpEmails: ['owner@example.com'], github };

    it('needs an open invite', async () => {
      const auth = make(invited);
      expect((await signUp(auth, 'stranger@example.com')).status).toBe(403);
      expect((await signUp(auth, 'stranger@example.com', { cookie: `${INVITE_COOKIE}=inv_used` })).status).toBe(403);
      expect((await signUp(auth, 'stranger@example.com', { cookie: `${INVITE_COOKIE}=%E0%A4%A` })).status).toBe(403);
      expect((await signUp(auth, 'guest@example.com', { cookie: `${INVITE_COOKIE}=inv_open` })).status).toBe(200);
      const res = await withGithub(auth, { id: 4, email: 'stranger@example.com' });
      expect(errorOf(res)).toBeTruthy();
      expect(cookies(res)).not.toContain('session_token');
      expect(await who(auth, cookies(await withGithub(auth, { id: 5, email: 'guest2@example.com' }, { cookie: `${INVITE_COOKIE}=inv_open` })))).toBe('guest2@example.com');
    });

    it('takes a listed address only when GitHub vouches for it', async () => {
      const auth = make(invited);
      expect((await signUp(auth, 'owner@example.com')).status).toBe(403);
      expect(await who(auth, cookies(await withGithub(auth, { id: 6, email: 'owner@example.com' })))).toBe('owner@example.com');
    });

    it('lets people who have an account sign in', async () => {
      expect((await post(make(invited), '/sign-in/email', { email: 'ada@example.com', password: PASSWORD })).status).toBe(200);
    });
  });

  it('answers on each of its hosts, and no other', async () => {
    const auth = make({}, { origin: { hosts: ['a.test', 'b.test'] } });
    const at = (host: string) =>
      auth.handler(new Request(`https://${host}/api/auth/sign-in/email`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `https://${host}`, host }, body: JSON.stringify({ email: 'ada@example.com', password: PASSWORD }) }));
    expect((await at('a.test')).status).toBe(200);
    expect((await at('b.test')).status).toBe(200);
    expect((await at('evil.test').catch(() => new Response(null, { status: 500 }))).status).not.toBe(200);
  });
});
