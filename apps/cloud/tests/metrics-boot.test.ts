/**
 * What the console exports right after boot, through its real boot file and
 * container. The console has no /metrics endpoint: it pushes over OTLP, so a
 * local collector receives the metrics here.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

interface Point { attributes: { key: string; value: { stringValue?: string } }[]; asDouble?: number; asInt?: number | string }
interface Payload { resourceMetrics: { scopeMetrics: { metrics: { name: string; sum?: { dataPoints: Point[] } }[] }[] }[] }

const payloads: Payload[] = [];
let collector: Server;

beforeAll(async () => {
  collector = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/v1/metrics') payloads.push(JSON.parse(body) as Payload);
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
  vi.stubEnv('AIVOY_IN_CONTAINER', '1');
  // Nothing listens here. Booting does not connect, and publishing an invalidation fails.
  vi.stubEnv('DATABASE_URL', 'postgres://x:x@127.0.0.1:1/x');
  vi.stubEnv('AIVOY_MASTER_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_x');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3030');
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${(collector.address() as AddressInfo).port}`);
});

afterAll(() => {
  collector?.close();
  vi.unstubAllEnvs();
});

/** The last exported value of each label value of a counter. */
function counts(name: string, label: string): Record<string, number> {
  const points = payloads.at(-1)?.resourceMetrics.flatMap((r) => r.scopeMetrics).flatMap((s) => s.metrics).find((m) => m.name === name)?.sum?.dataPoints ?? [];
  return Object.fromEntries(points.map((p) => [p.attributes.find((a) => a.key === label)?.value.stringValue, Number(p.asDouble ?? p.asInt)]));
}

const failures = () => counts('aivoy.cache.invalidation_failed', 'type');

it('reports zero failed invalidations of every type at boot, then counts on the same series', async () => {
  await import('@/instrumentation-node');
  const { metrics } = await import('@opentelemetry/api');
  const flush = () => (metrics.getMeterProvider() as unknown as { forceFlush(): Promise<void> }).forceFlush();
  const { getContainer } = await import('@/lib/container');
  try {
    await flush();
    expect(failures()).toEqual({ key: 0, org: 0, env: 0, cred: 0, ikey: 0 });
    expect(counts('aivoy.runtime.probe', 'outcome')).toEqual({ ready: 0, waiting: 0 });
    expect(counts('aivoy.auth.requests', 'outcome')).toEqual({ ok: 0, refused: 0, error: 0 });

    const { invalidate } = await import('@/lib/invalidate');
    await invalidate({ type: 'key', id: 'k1' });
    await flush();
    expect(failures()).toEqual({ key: 1, org: 0, env: 0, cred: 0, ikey: 0 });
  } finally {
    await getContainer().stop();
  }
});
