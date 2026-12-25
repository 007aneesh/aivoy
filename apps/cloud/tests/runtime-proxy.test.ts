/**
 * The console's /embed/v1/* routes forward to the chat runtime. A stand-in
 * runtime on a local port records what arrives and streams an answer back.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ClientAddressSigner } from '@aivoy/net/client-address';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const error = vi.fn();
const warn = vi.fn();
const masterKey = Buffer.alloc(32, 7).toString('base64');
let trustProxy = 0;
let runtimeUrl = 'http://127.0.0.1:1';
vi.mock('@/lib/container', () => ({ getContainer: () => ({ config: { runtime: { url: runtimeUrl, trustProxy }, secrets: { masterKey, previousMasterKeys: [] } }, logger: { error, warn } }) }));

const chat = await import('@/app/embed/v1/chat/route');
const v2 = await import('@/app/embed/v2/[...path]/route');

describe('embed v1 proxy', () => {
  let server: Server;
  const seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let aborted = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (req.url?.startsWith('/v2/')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Aivoy-Run-Id': 'run_1', 'Access-Control-Expose-Headers': 'X-Aivoy-Run-Id' });
          res.end('id: 3\nevent: message.delta\ndata: {"type":"message.delta","text":"hi"}\n\n');
          return;
        }
        if (req.url?.includes('refuse')) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': 'https://shop.example' });
          res.end(JSON.stringify({ error: 'Origin "https://shop.example" is not allowed for this token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-RateLimit-Remaining': '9', Connection: 'keep-alive' });
        res.write(JSON.stringify({ type: 'text', delta: 'Hel' }) + '\n');
        setTimeout(() => {
          if (req.url?.includes('slow')) return; // never finishes: the client hangs up
          res.end(JSON.stringify({ type: 'done' }) + '\n');
        }, 20);
        res.on('close', () => {
          if (!res.writableFinished) aborted = true;
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    runtimeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it('forwards the request and streams the NDJSON answer unchanged', async () => {
    const res = await chat.POST(
      new Request('http://console.test/embed/v1/chat', {
        method: 'POST',
        headers: { Authorization: 'Bearer pk_x', Origin: 'https://shop.example', 'Content-Type': 'application/json', Cookie: '__session=console-secret' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(res.headers.get('x-ratelimit-remaining')).toBe('9');
    expect(res.headers.get('connection')).toBeNull();
    expect(await res.text()).toBe('{"type":"text","delta":"Hel"}\n{"type":"done"}\n');

    const req = seen.at(-1)!;
    expect(req).toMatchObject({ method: 'POST', url: '/embed/v1/chat', body: '{"messages":[{"role":"user","content":"hi"}]}' });
    expect(req.headers).toMatchObject({ authorization: 'Bearer pk_x', origin: 'https://shop.example' });
    // Console cookies never reach the runtime.
    expect(req.headers.cookie).toBeUndefined();
  });

  it('passes runtime error statuses and bodies through, query string included', async () => {
    const res = await chat.POST(new Request('http://console.test/embed/v1/chat?refuse=1', { method: 'POST', headers: { Authorization: 'Bearer pk_x', Origin: 'https://shop.example' } }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringContaining('not allowed') });
    expect(seen.at(-1)!.url).toBe('/embed/v1/chat?refuse=1');
  });

  it('hangs up on the runtime when the client disconnects', async () => {
    aborted = false;
    const ac = new AbortController();
    const res = await chat.POST(new Request('http://console.test/embed/v1/chat?slow=1', { method: 'POST', body: '{}', signal: ac.signal }));
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 3_000 });
  });

  it('answers 502 with a fix when the runtime is down', async () => {
    const saved = runtimeUrl;
    runtimeUrl = 'http://127.0.0.1:1';
    try {
      const res = await chat.POST(new Request('http://console.test/embed/v1/chat', { method: 'POST', headers: { Origin: 'https://shop.example' }, body: '{}' }));
      expect(res.status).toBe(502);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://shop.example');
      expect(await res.json()).toEqual({ error: expect.stringContaining('AIVOY_RUNTIME_URL') });
      expect(error).toHaveBeenCalledWith('runtime_proxy.unreachable', expect.objectContaining({ path: '/embed/v1/chat' }));
    } finally {
      runtimeUrl = saved;
    }
  });

  it('forwards /embed/v2/* to the runtime /v2/* with the resume header and query', async () => {
    const res = await v2.GET(
      new Request('http://console.test/embed/v2/runs/run_1/events?after=2', { headers: { Authorization: 'Bearer tok', 'Last-Event-ID': '2', Accept: 'text/event-stream' } }),
      { params: Promise.resolve({ path: ['runs', 'run_1', 'events'] }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-aivoy-run-id')).toBe('run_1');
    expect(await res.text()).toContain('"text":"hi"');
    const req = seen.at(-1)!;
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/v2/runs/run_1/events?after=2');
    expect(req.headers['last-event-id']).toBe('2');
    expect(req.headers.authorization).toBe('Bearer tok');
  });

  it('signs the visitor address its own proxies report, never one the visitor sends', async () => {
    const addresses = new ClientAddressSigner(masterKey);
    const send = async (hops: number, headers: Record<string, string>) => {
      trustProxy = hops;
      await chat.POST(new Request('http://console.test/embed/v1/chat', { method: 'POST', body: '{}', headers }));
      const value = seen.at(-1)!.headers['x-aivoy-client-address'] as string | undefined;
      return value === undefined ? undefined : addresses.verify(value);
    };
    const forged = { 'X-Aivoy-Client-Address': addresses.sign('6.6.6.6')! };
    expect(await send(1, { ...forged, 'X-Forwarded-For': '6.6.6.6, 203.0.113.7' })).toBe('203.0.113.7');
    expect(await send(3, { 'X-Forwarded-For': '6.6.6.6, 203.0.113.7, 10.0.0.2, 10.0.0.3' })).toBe('203.0.113.7');
    // No trusted proxy: the console cannot know the address, so it says nothing.
    expect(await send(0, { ...forged, 'X-Forwarded-For': '6.6.6.6' })).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    // Told to expect more proxies than there are: also nothing, and one warning.
    expect(await send(3, { 'X-Forwarded-For': '203.0.113.7' })).toBeUndefined();
    expect(await send(3, { 'X-Forwarded-For': '203.0.113.7' })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('client_address.unknown', expect.objectContaining({ hint: expect.stringContaining('AIVOY_TRUST_PROXY') }));
  });

  it('encodes each path segment, so a crafted id cannot reach another runtime route', async () => {
    await v2.POST(new Request('http://console.test/embed/v2/x', { method: 'POST', body: '{}' }), { params: Promise.resolve({ path: ['conversations', '..%2F..%2Fapi', 'messages'] }) });
    expect(seen.at(-1)!.url).toBe('/v2/conversations/..%252F..%252Fapi/messages');
    const before = seen.length;
    const res = await v2.GET(new Request('http://console.test/embed/v2/x'), { params: Promise.resolve({ path: ['..', 'api', 'health'] }) });
    expect(res.status).toBe(404);
    expect(seen.length).toBe(before);
  });
});
