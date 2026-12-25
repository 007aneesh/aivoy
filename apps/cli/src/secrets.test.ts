import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '@aivoy/db';
import { credentialAad, decryptSecret, generateIdentityKey, identityKeyAad, LocalKeyProvider } from '@aivoy/secrets';
import { runChecks } from './commands/doctor';
import { secrets } from './commands/secrets';
import { createOutput } from './ui';

function capture() {
  let text = '';
  return { out: createOutput((s) => (text += s), false), text: () => text };
}

const OLD = Buffer.alloc(32, 1).toString('base64');
const NEW = Buffer.alloc(32, 2).toString('base64');

function sealV1(masterKey: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(masterKey, 'base64'), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]).toString('base64');
}

describe('aivoy secrets', () => {
  it('rejects unknown subcommands with exit code 64', async () => {
    const c = capture();
    expect(await secrets({ out: c.out, sub: 'rotate' })).toBe(64);
    expect(c.text()).toContain('usage: aivoy secrets rewrap');
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('aivoy secrets rewrap against Postgres', () => {
  let url: string;
  let sql: postgres.Sql;
  let orgId: string;
  const saved = { ...process.env };

  beforeAll(async () => {
    const name = `aivoy_test_cli_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(process.env.TEST_DATABASE_URL!);
    target.pathname = `/${name}`;
    url = target.toString();
    await runMigrations({ url, ssl: 'auto' });
    sql = postgres(url, { max: 1, onnotice: () => {} });
    const [org] = await sql`insert into organizations (name, webhook_signing_secret) values ('Org', 'whsec') returning id`;
    orgId = org!.id;
    // A v1 credential sealed with the old master key.
    await sql`insert into provider_credentials (organization_id, provider, label, encrypted_key, model) values (${orgId}, 'openai', 'v1', ${sealV1(OLD, 'sk-from-v1')}, 'gpt')`;
    // The operator rotated: new key current, old key kept as previous.
    process.env.DATABASE_URL = url;
    process.env.AIVOY_MASTER_KEY = NEW;
    process.env.AIVOY_MASTER_KEYS_PREVIOUS = OLD;
  });

  afterAll(async () => {
    process.env = saved;
    await sql?.end();
  });

  const env = () => ({ DATABASE_URL: url, AIVOY_MASTER_KEY: NEW, AIVOY_MASTER_KEYS_PREVIOUS: OLD });
  const doctorLabel = async () => (await runChecks({ root: mkdtempSync(join(tmpdir(), 'aivoy-cli-')), env: env(), checkDocker: () => true })).find((c) => /credential/.test(c.label));

  it('doctor warns about the legacy credential', async () => {
    expect(await doctorLabel()).toMatchObject({ status: 'warn', label: '1 credential(s) need rewrapping (1 legacy)', detail: 'run `pnpm aivoy secrets rewrap`' });
  });

  it('--dry-run reports without writing', async () => {
    const c = capture();
    expect(await secrets({ out: c.out, sub: 'rewrap', dryRun: true })).toBe(0);
    expect(c.text()).toContain('would convert 1 legacy credential(s)');
    const [row] = await sql`select wrapped_key from provider_credentials`;
    expect(row!.wrapped_key).toBeNull();
  });

  it('converts the credential to an envelope under the new key, then is a no-op', async () => {
    const c = capture();
    expect(await secrets({ out: c.out, sub: 'rewrap' })).toBe(0);
    expect(c.text()).toContain('converted 1 legacy credential(s)');

    const [row] = await sql`select encrypted_key, wrapped_key, key_provider, key_id from provider_credentials`;
    const onlyNew = new LocalKeyProvider({ masterKey: NEW });
    expect(row!.key_id).toBe(onlyNew.currentKeyId());
    const plain = await decryptSecret(onlyNew, { ciphertext: row!.encrypted_key, wrappedKey: row!.wrapped_key, keyProvider: row!.key_provider, keyId: row!.key_id }, credentialAad(orgId));
    expect(plain).toBe('sk-from-v1');

    const again = capture();
    expect(await secrets({ out: again.out, sub: 'rewrap' })).toBe(0);
    expect(again.text()).toContain('converted 0 legacy credential(s)');
    expect(again.text()).toContain('rewrapped 0 data key(s)');
    expect(await doctorLabel()).toMatchObject({ status: 'ok', label: 'credentials use the current master key (1)' });
  });

  it('rewraps identity signing keys with the credentials', async () => {
    const [prod] = await sql`insert into environments (organization_id, slug, name) values (${orgId}, 'production', 'Production') returning id`;
    const { kid, secret, sealed } = await generateIdentityKey(new LocalKeyProvider({ masterKey: OLD }), orgId);
    await sql`insert into identity_signing_keys (organization_id, environment_id, kid, encrypted_secret, wrapped_key, key_provider, key_id)
      values (${orgId}, ${prod!.id}, ${kid}, ${sealed.ciphertext}, ${sealed.wrappedKey}, ${sealed.keyProvider}, ${sealed.keyId})`;
    const c = capture();
    expect(await secrets({ out: c.out, sub: 'rewrap' })).toBe(0);
    expect(c.text()).toContain('rewrapped 1 of 1 identity key(s)');
    const [row] = await sql`select encrypted_secret, wrapped_key, key_provider, key_id from identity_signing_keys`;
    const onlyNew = new LocalKeyProvider({ masterKey: NEW });
    expect(row!.key_id).toBe(onlyNew.currentKeyId());
    expect(await decryptSecret(onlyNew, { ciphertext: row!.encrypted_secret, wrappedKey: row!.wrapped_key, keyProvider: row!.key_provider, keyId: row!.key_id }, identityKeyAad(orgId, kid))).toBe(secret);
  });

  it('doctor warns about keys that became server-to-server only', async () => {
    const [prod] = await sql`select id from environments where organization_id = ${orgId} limit 1`;
    await sql`insert into publishable_keys (organization_id, environment_id, public_token, allowed_origins) values (${orgId}, ${prod!.id}, 'pk_server_only', '[]')`;
    const checks = await runChecks({ root: mkdtempSync(join(tmpdir(), 'aivoy-cli-')), env: env(), checkDocker: () => true });
    expect(checks.find((c) => /allowed origins/.test(c.label))).toMatchObject({ status: 'warn', label: '1 active key(s) have no allowed origins and refuse browser requests' });
  });

  it('fails and names the fix when no configured key opens a credential', async () => {
    await sql`insert into provider_credentials (organization_id, provider, label, encrypted_key, model) values (${orgId}, 'openai', 'lost', ${sealV1(Buffer.alloc(32, 9).toString('base64'), 'sk-lost')}, 'gpt')`;
    const c = capture();
    expect(await secrets({ out: c.out, sub: 'rewrap' })).toBe(1);
    expect(c.text()).toContain('AIVOY_MASTER_KEYS_PREVIOUS');
  });
});
