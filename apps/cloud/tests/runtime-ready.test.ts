import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const warn = vi.fn();
let runtimeUrl = '';
vi.mock('@/lib/container', () => ({ getContainer: () => ({ config: { runtime: { url: runtimeUrl } }, logger: { warn } }) }));

let server: Server;
let hits: string[];
let answer: { status: number; body: string };

beforeEach(async () => {
  hits = [];
  answer = { status: 200, body: '{"status":"ok"}' };
  warn.mockReset();
  vi.resetModules();
  server = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(answer.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  runtimeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => void server.close());

const ask = async () => {
  const { GET } = await import('@/app/embed/v1/ready/route');
  const res = await GET();
  expect(res.status).toBe(200);
  expect(res.headers.get('access-control-allow-origin')).toBe('*');
  expect(res.headers.get('cache-control')).toBe('no-store');
  return res.json();
};

it('says ready when the runtime answers, and many visitors at once cost one request', async () => {
  expect(await Promise.all([ask(), ask(), ask()])).toEqual([{ ready: true }, { ready: true }, { ready: true }]);
  expect(hits).toEqual(['/api/live']);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  ['a gateway error', { status: 503, body: 'starting' }],
  ["the host's own 200 loading page", { status: 200, body: '<html>Service waking up</html>' }],
])('is not ready on %s', async (_name, reply) => {
  answer = reply;
  expect(await ask()).toEqual({ ready: false });
  expect(warn).toHaveBeenCalledWith('runtime.not_ready', expect.objectContaining({ runtimeUrl }));
});

it('is not ready when nothing listens', async () => {
  runtimeUrl = 'http://127.0.0.1:1';
  expect(await ask()).toEqual({ ready: false });
});

it('keepRuntimeAwake asks until the runtime is up, then at most once a minute', async () => {
  const { keepRuntimeAwake } = await import('@/lib/runtimeReady');
  answer = { status: 503, body: '' };
  await keepRuntimeAwake();
  answer = { status: 200, body: '{"status":"ok"}' };
  await keepRuntimeAwake();
  await keepRuntimeAwake();
  expect(hits).toHaveLength(2);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  await keepRuntimeAwake();
  vi.restoreAllMocks();
  expect(hits).toHaveLength(3);
});
