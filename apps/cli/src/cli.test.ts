import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateQueue } from '@aivoy/knowledge';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '@aivoy/db';
import { init } from './commands/init';
import { nodeVersionCheck, pgvectorCheck, jobQueueCheck, runChecks, runtimeCheck } from './commands/doctor';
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

describe('nodeVersionCheck', () => {
  it('requires Node 22.12 or newer', () => {
    expect(nodeVersionCheck('20.18.0')).toMatchObject({ status: 'fail', detail: 'aivoy needs Node 22.12 or newer' });
    expect(nodeVersionCheck('22.11.0').status).toBe('fail');
    expect(nodeVersionCheck('22.12.0').status).toBe('ok');
    expect(nodeVersionCheck('24.1.0').status).toBe('ok');
  });
});

describe('pgvectorCheck', () => {
  it('fails without pgvector 0.8, because migrations stop there', () => {
    expect(pgvectorCheck({ available: null, installed: null, canCreate: true })).toMatchObject({ status: 'fail', label: 'pgvector not available' });
    expect(pgvectorCheck({ available: '0.7.4', installed: null, canCreate: true })).toMatchObject({ status: 'fail', detail: expect.stringContaining('upgrade pgvector') });
    expect(pgvectorCheck({ available: '0.8.1', installed: '0.7.4', canCreate: true })).toMatchObject({ status: 'fail', detail: expect.stringContaining('ALTER EXTENSION') });
  });
  it('warns when the role cannot enable it', () => {
    expect(pgvectorCheck({ available: '0.8.1', installed: null, canCreate: false })).toMatchObject({ status: 'warn', detail: expect.stringContaining('CREATE EXTENSION') });
    expect(pgvectorCheck({ available: '0.8.1', installed: '0.8.1', canCreate: false })).toMatchObject({ status: 'ok' });
    expect(pgvectorCheck({ available: '1.0.0', installed: null, canCreate: true })).toMatchObject({ status: 'ok' });
  });
});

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

describe('runtime check', () => {
  it('warns with the fix when the runtime is down or unhealthy, and names the bus when healthy', async () => {
    expect(await runtimeCheck('http://localhost:3040', async () => ({ reachable: false }))).toMatchObject({ status: 'warn', label: 'chat runtime not reachable', detail: expect.stringContaining('docker run aivoy runtime') });
    expect(await runtimeCheck('http://rt:3040', async () => ({ reachable: true, status: 'down' }))).toMatchObject({ status: 'warn', label: 'chat runtime down' });
    expect(await runtimeCheck('http://rt:3040', async () => ({ reachable: true, status: 'ok', bus: 'redis' }))).toEqual({ status: 'ok', label: 'chat runtime healthy (redis event bus)', detail: 'http://rt:3040' });
  });
});

describe('doctor checks', () => {
  it('reports invalid config and an unreachable database as failures', async () => {
    const root = tempRepo();
    const checks = await runChecks({ root, env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_SSL: 'disable' }, checkDocker: () => true, probeRuntime: async () => ({ reachable: false }) });
    const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
    expect(byLabel['configuration invalid']?.status).toBe('fail');
    expect(byLabel['configuration invalid']?.detail).toContain('AIVOY_MASTER_KEY');
    expect(byLabel['Postgres unreachable']?.status).toBe('fail');
    expect(byLabel['Postgres unreachable']?.detail).not.toContain(':p@');
    expect(byLabel['no .env']?.status).toBe('warn');
    expect(byLabel['event bus: Postgres LISTEN/NOTIFY']?.status).toBe('ok');
    expect(byLabel['chat runtime not reachable']?.status).toBe('warn');
  });

  it('skips the .env and Docker checks inside the container image', async () => {
    const root = tempRepo();
    const checks = await runChecks({
      root,
      env: { AIVOY_IN_CONTAINER: '1', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_SSL: 'disable' },
      checkDocker: () => false,
      probeRuntime: async () => ({ reachable: false }),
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
    await migrateQueue({ url: target.toString(), ssl: 'auto' });
    const env = {
      DATABASE_URL: target.toString(),
      AIVOY_MASTER_KEY: KEY,
      CLERK_SECRET_KEY: 'sk_test_x',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_x',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3030',
    };
    const checks = await runChecks({ root, env, checkDocker: () => true, probeRuntime: async () => ({ reachable: true, status: 'ok', bus: 'postgres' }) });
    expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(checks.map((c) => c.label)).toEqual(expect.arrayContaining(['configuration valid', expect.stringMatching(/^pgvector \d+\.\d+/), 'job queue ready']));

    // A job nobody picks up is the only sign that no worker runs.
    const sql = postgres(target.toString(), { max: 1, onnotice: () => {} });
    await sql`insert into pgboss.job (name, start_after) values ('kb.ingest', now() - interval '12 minutes')`;
    expect(await jobQueueCheck(sql)).toMatchObject({ status: 'warn', label: '1 job(s) waiting for up to 12 min' });
    await sql.end();
  });
});
