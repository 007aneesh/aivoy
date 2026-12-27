import { hashPassword } from '@aivoy/auth/password';
import { createAuth } from '@aivoy/auth';
import { runMigrations } from '@aivoy/db';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users } from './commands/users';
import { createOutput } from './ui';

function capture() {
  let text = '';
  return { out: createOutput((s) => (text += s), false), text: () => text };
}

it.each([[undefined, undefined], ['reset-password', undefined], ['delete', 'a@example.com']])('explains itself for %s %s', async (sub, email) => {
  const c = capture();
  expect(await users({ out: c.out, sub, email })).toBe(64);
  expect(c.text()).toContain('usage: aivoy users reset-password <email>');
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('aivoy users reset-password', () => {
  let sql: postgres.Sql;
  let url: string;
  const saved = { ...process.env };

  beforeAll(async () => {
    const name = `aivoy_test_users_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(process.env.TEST_DATABASE_URL!);
    target.pathname = `/${name}`;
    url = target.toString();
    await runMigrations({ url, ssl: 'auto' });
    process.env.DATABASE_URL = url;
    sql = postgres(url, { max: 1 });
    for (const [email, provider, password] of [
      ['ada@example.com', 'credential', await hashPassword('forgotten password')],
      ['bob@example.com', 'credential', await hashPassword('bobs own password')],
      ['git@example.com', 'github', null],
    ] as const) {
      const [user] = await sql`insert into auth_users (name, email) values ('x', ${email}) returning id`;
      await sql`insert into auth_accounts (user_id, provider_id, account_id, password) values (${user!.id}, ${provider}, ${user!.id}, ${password})`;
      await sql`insert into auth_sessions (user_id, token, expires_at) values (${user!.id}, ${email}, now() + interval '1 day')`;
    }
  });
  afterAll(async () => {
    process.env = saved;
    await sql?.end();
  });

  it('prints a password that works, ends that person\'s sessions and touches nobody else', async () => {
    const [bob] = await sql`select password from auth_accounts where password is not null and account_id = (select id::text from auth_users where email = 'bob@example.com')`;
    const c = capture();
    expect(await users({ out: c.out, sub: 'reset-password', email: 'Ada@Example.com' })).toBe(0);
    const password = /shown once\s+(\S+)/.exec(c.text())![1]!;
    expect(password).toHaveLength(20);

    const auth = createAuth({ auth: { provider: 'aivoy', password: 'true', signUp: 'open', signUpEmails: [] }, database: { url, ssl: 'auto' }, masterKey: Buffer.alloc(32, 1).toString('base64'), origin: 'https://console.test', isOpenInvite: async () => false });
    const signIn = async (pw: string) =>
      (await auth.handler(new Request('https://console.test/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://console.test' }, body: JSON.stringify({ email: 'ada@example.com', password: pw }) }))).status;
    try {
      expect(await signIn('forgotten password')).toBe(401);
      expect(await signIn(password)).toBe(200);
    } finally {
      await auth.close();
    }
    expect((await sql`select token from auth_sessions where token like '%@%' order by token`).map((r) => r.token)).toEqual(['bob@example.com', 'git@example.com']);
    const [after] = await sql`select password from auth_accounts where account_id = (select id::text from auth_users where email = 'bob@example.com')`;
    expect(after!.password).toBe(bob!.password);
  });

  it('says so when there is nothing to reset', async () => {
    const unknown = capture();
    expect(await users({ out: unknown.out, sub: 'reset-password', email: 'nobody@example.com' })).toBe(1);
    expect(unknown.text()).toContain('no account');
    const social = capture();
    expect(await users({ out: social.out, sub: 'reset-password', email: 'git@example.com' })).toBe(1);
    expect(social.text()).toContain('GitHub or Google');
  });
});
