import { connect, createServer } from 'node:net';
import { metrics } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import { lazyMeter } from './metrics';
import { startTelemetry } from './telemetry';

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

const base = { serviceName: 'aivoy-test', logLevel: 'info' as const, sampleRatio: 1 };

// Instruments made at import time, before telemetry starts, as in runtime-core.
const lazy = lazyMeter('aivoy.test');
const runs = lazy.createCounter('aivoy.test.runs');
const latency = lazy.createHistogram('aivoy.test.first_token_ms', { unit: 'ms' });
const inFlight = lazy.createUpDownCounter('aivoy.test.in_flight');
const eager = metrics.getMeter('aivoy.test').createCounter('aivoy.test.eager');

describe('startTelemetry', () => {
  let stop: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await stop?.();
    stop = null;
  });

  it('does nothing with no exporter configured', async () => {
    expect((await startTelemetry(base)).enabled).toBe(false);
  });

  it('serves Prometheus metrics, including instruments created before it started', async () => {
    const port = await freePort();
    const telemetry = await startTelemetry({ ...base, metricsPort: port }, { 'aivoy.role': 'runtime' });
    stop = () => telemetry.shutdown();
    runs.add(2, { status: 'completed' });
    latency.record(120);
    inFlight.add(3);
    inFlight.add(-1);
    eager.add(1);

    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    expect(text).toMatch(/^aivoy_test_runs_total\{status="completed"\} 2/m);
    expect(text).toMatch(/^aivoy_test_first_token_ms_bucket\{le="250"\} 1/m);
    expect(text).toMatch(/^aivoy_test_in_flight 2/m);
    expect(text).toMatch(/^target_info\{.*service_name="aivoy-test"/m);
    // The trap lazyMeter exists for: a meter taken before the provider never reports.
    expect(text).not.toContain('aivoy_test_eager');
  });

  it('survives a malformed request', async () => {
    const port = await freePort();
    const telemetry = await startTelemetry({ ...base, metricsPort: port });
    stop = () => telemetry.shutdown();
    const ask = (path: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.end(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
        let answer = '';
        socket.on('data', (d) => (answer += d)).on('close', () => resolve(answer.split('\r\n')[0]!)).on('error', reject);
      });
    // An absolute address the URL parser rejects used to end the process.
    expect(await ask('http://[')).toBe('HTTP/1.1 404 Not Found');
    expect(await ask('//')).toBe('HTTP/1.1 404 Not Found');
    expect(await ask('/metrics?x=1')).toBe('HTTP/1.1 200 OK');
  });

  it('releases the port on shutdown and stops recording', async () => {
    const port = await freePort();
    const telemetry = await startTelemetry({ ...base, metricsPort: port });
    await telemetry.shutdown();
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
    runs.add(1); // no provider: a no-op, not an error
  });
});
