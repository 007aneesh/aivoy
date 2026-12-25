/**
 * The bundled runtime as a real process, scraped before it serves anything.
 * Alerts on `increase()` miss a count whose first sample is already 1, so
 * the counters behind them must be at 0 from the start.
 * Skipped without TEST_DATABASE_URL.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '@aivoy/db';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

describe.skipIf(!url)('metrics of a runtime that just started', () => {
  let child: ChildProcess;
  let dir: string;
  let out = '';
  let metrics = '';

  /** Values of the series of `name` that carry all of `labels`. */
  const values = (name: string, labels: Record<string, string> = {}) =>
    metrics
      .split('\n')
      .filter((line) => new RegExp(`^${name}[{ ]`).test(line) && Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`)))
      .map((line) => Number(line.replace(/^[^{ ]+(\{.*\})? /, '').split(' ')[0]));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aivoy-runtime-'));
    execFileSync('pnpm', ['exec', 'tsup', '--out-dir', dir, '--silent'], { cwd: join(__dirname, '..') });

    const name = `aivoy_test_runtime_metrics_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    await runMigrations({ url: target.toString(), ssl: 'auto' });

    const [port, metricsPort] = [await freePort(), await freePort()];
    child = spawn(process.execPath, [join(dir, 'runtime.mjs')], {
      cwd: dir,
      env: { PATH: process.env.PATH, AIVOY_IN_CONTAINER: '1', DATABASE_URL: target.toString(), AIVOY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'), AIVOY_RUNTIME_PORT: String(port), AIVOY_METRICS_PORT: String(metricsPort) },
    });
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    await vi.waitFor(() => expect(out).toContain('"msg":"runtime.listening"'), { timeout: 25_000, interval: 100 });
    metrics = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
  }, 90_000);

  afterAll(() => {
    child?.kill('SIGKILL');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('AivoyRunsLost', () => {
    expect(values('aivoy_runs_lost_total'), metrics).toEqual([0]);
  });

  it.each(['openai', 'anthropic', 'gemini', 'grok'])('AivoyModelCredentialRejected and AivoyCircuitBreakerOpen for %s', (provider) => {
    expect(values('aivoy_llm_calls_total', { provider, outcome: 'auth_failed' }), metrics).toEqual([0]);
    expect(values('aivoy_llm_breaker_opened_total', { provider }), metrics).toEqual([0]);
  });

  it('AivoyMaintenanceFailing', () => {
    expect(values('aivoy_maintenance_runs_total', { outcome: 'failed' }), metrics).toEqual([0]);
  });

  it('AivoyRunsStuckInFlight, which needs a finished-runs count even when no run ever finishes', () => {
    const finished = values('aivoy_runs_total');
    expect(finished.length, metrics).toBeGreaterThan(0);
    expect(finished.every((v) => v === 0)).toBe(true);
  });

  it.each(['keywords_only', 'failed'])('knowledge searches: %s', (outcome) => {
    expect(values('aivoy_knowledge_searches_total', { outcome }), metrics).toEqual([0]);
  });
});
