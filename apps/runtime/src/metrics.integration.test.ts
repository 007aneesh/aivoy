/** The real process: which counts a fresh runtime reports as zero. Skipped without TEST_DATABASE_URL. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { runMigrations } from '@aivoy/db';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

describe.skipIf(!url)('metrics of a fresh runtime', () => {
  let child: ChildProcess;
  let metricsPort: number;
  let out = '';

  beforeAll(async () => {
    const name = `aivoy_test_metrics_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    await runMigrations({ url: target.toString(), ssl: 'auto' });
    metricsPort = await freePort();
    child = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'main.ts')], {
      env: {
        PATH: process.env.PATH,
        AIVOY_IN_CONTAINER: '1',
        DATABASE_URL: target.toString(),
        AIVOY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
        AIVOY_RUNTIME_PORT: String(await freePort()),
        AIVOY_METRICS_PORT: String(metricsPort),
      },
    });
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
  });
  afterAll(() => void child?.kill('SIGKILL'));

  it('has a zero for every count whose first increase raises an alert', async () => {
    // Starting from TypeScript source takes a second alone and far longer next to other suites.
    await expect.poll(() => out, { timeout: 50_000 }).toContain('runtime.listening');
    const text = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
    expect(text).toMatch(/^aivoy_runs_lost_total 0/m);
    expect(text).toMatch(/^aivoy_runs_total\{status="completed"\} 0/m);
    expect(text).toMatch(/^aivoy_maintenance_runs_total\{outcome="failed"\} 0/m);
    for (const provider of ['openai', 'anthropic', 'gemini', 'grok']) {
      expect(text).toContain(`aivoy_llm_calls_total{provider="${provider}",outcome="auth_failed"} 0`);
      expect(text).toContain(`aivoy_llm_breaker_opened_total{provider="${provider}"} 0`);
    }
  }, 60_000);
});
