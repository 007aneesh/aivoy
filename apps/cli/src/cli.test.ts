import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '@aivoy/db';
import { init } from './commands/init';
import { runChecks } from './commands/doctor';
import { createOutput } from './ui';

function capture() {
  let text = '';
  return { out: createOutput((s) => (text += s), false), text: () => text };
}

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'aivoy-cli-'));
  writeFileSync(join(root, '.env.example'), 'DATABASE_URL=postgres://a@localhost:5433/b\nAIVOY_MASTER_KEY=\nCLERK_SECRET_KEY=\n');
  return root;
}

const KEY = Buffer.alloc(32, 1).toString('base64');

describe('init', () => {
  it('writes .env with a 32-byte master key and owner-only permissions', () => {
    const root = tempRepo();
    const { out, text } = capture();
    expect(init({ root, out, checkDocker: () => true })).toBe(0);
    const env = readFileSync(join(root, '.env'), 'utf8');
    const key = /^AIVOY_MASTER_KEY=(.+)$/m.exec(env)?.[1];
    expect(Buffer.from(key!, 'base64')).toHaveLength(32);
    expect(env).toContain('DATABASE_URL=postgres://a@localhost:5433/b');
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600);
    expect(text()).toContain('Docker is running');
  });

  it('leaves an existing .env alone unless --force', () => {
    const root = tempRepo();
    writeFileSync(join(root, '.env'), 'MINE=1\n');
    const { out, text } = capture();
    expect(init({ root, out, checkDocker: () => false })).toBe(0);
    expect(readFileSync(join(root, '.env'), 'utf8')).toBe('MINE=1\n');
    expect(text()).toContain('already exists');
    expect(text()).toContain('Docker is not running');

    init({ root, force: true, out, checkDocker: () => false });
    expect(readFileSync(join(root, '.env'), 'utf8')).toContain('AIVOY_MASTER_KEY=');
  });

  it('fails without .env.example', () => {
    const root = mkdtempSync(join(tmpdir(), 'aivoy-cli-'));
    expect(init({ root, out: capture().out })).toBe(1);
  });
});

describe('doctor checks', () => {
  it('reports invalid config and an unreachable database as failures', async () => {
    const root = tempRepo();
    const checks = await runChecks({ root, env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_SSL: 'disable' }, checkDocker: () => true });
    const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
    expect(byLabel['configuration invalid']?.status).toBe('fail');
    expect(byLabel['configuration invalid']?.detail).toContain('AIVOY_MASTER_KEY');
    expect(byLabel['Postgres unreachable']?.status).toBe('fail');
    expect(byLabel['Postgres unreachable']?.detail).not.toContain(':p@');
    expect(byLabel['no .env']?.status).toBe('warn');
  });

  it('skips the .env and Docker checks inside the container image', async () => {
    const root = tempRepo();
    const checks = await runChecks({
      root,
      env: { AIVOY_IN_CONTAINER: '1', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_SSL: 'disable' },
      checkDocker: () => false,
    });
    const labels = checks.map((c) => c.label);
    expect(labels).not.toContain('no .env');
    expect(labels).not.toContain('Docker not running');
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)('passes against a migrated database', async () => {
    const root = tempRepo();
    writeFileSync(join(root, '.env'), '');
    // Fresh database per run: nothing existing is modified or dropped.
    const name = `aivoy_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(process.env.TEST_DATABASE_URL!);
    target.pathname = `/${name}`;
    await runMigrations({ url: target.toString(), ssl: 'auto' });
    const env = {
      DATABASE_URL: target.toString(),
      AIVOY_MASTER_KEY: KEY,
      CLERK_SECRET_KEY: 'sk_test_x',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_x',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3030',
    };
    const checks = await runChecks({ root, env, checkDocker: () => true });
    expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(checks.map((c) => c.label)).toEqual(expect.arrayContaining(['configuration valid', 'pgvector available']));
  });
});
