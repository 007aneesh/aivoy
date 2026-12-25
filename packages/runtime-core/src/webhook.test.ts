import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerTool } from './context';
import { createWebhookEgress, invokeWebhook, type WebhookEgressOptions } from './webhook';

let server: Server | null = null;
let hits: { method?: string; url?: string; body: string; headers: IncomingMessage['headers'] }[] = [];
async function serve(handler: RequestListener): Promise<number> {
  hits = [];
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (p: Buffer) => parts.push(p));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() });
      handler(req, res);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r(null)));
  server = null;
});

const call = (webhookUrl: string, egress: WebhookEgressOptions = {}, signal = new AbortController().signal) =>
  invokeWebhook({ id: 't', name: 'lookup', description: '', parameters: {}, webhookUrl, renderAs: null } as ServerTool, { q: 1 }, { tenantId: 'org', tokenId: 'key', signingSecret: 's', requestId: 'run' }, signal, createWebhookEgress(egress));

/** Name resolution as an attacker's DNS would do it. */
const resolvesTo = (...list: string[]) => ((_h: string, _o: object, cb: (e: null, a: object[]) => void) => cb(null, list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })))) as never;

describe('invokeWebhook', () => {
  it('does not connect to a private address', async () => {
    const port = await serve((_q, s) => s.end('"secret"'));
    for (const host of ['127.0.0.1', '2130706433', '[::ffff:127.0.0.1]']) {
      expect(await call(`http://${host}:${port}/`)).toMatchObject({ ok: false, status: 0, blocked: expect.stringContaining('private or reserved address') });
    }
    expect(hits).toHaveLength(0);
  });

  it('does not connect to a name that resolves to a private address, even next to a public one', async () => {
    const port = await serve((_q, s) => s.end('"secret"'));
    for (const answer of [['127.0.0.1'], ['93.184.216.34', '127.0.0.1']]) {
      expect(await call(`http://tool.example:${port}/`, { lookup: resolvesTo(...answer) })).toMatchObject({ ok: false, blocked: expect.stringContaining('private or reserved address') });
    }
    expect(hits).toHaveLength(0);
  });

  it('does not follow a redirect to a private address, by number or by name', async () => {
    let target = '';
    const port = await serve((_q, s) => s.writeHead(307, { Location: target }).end());
    const isPublic = (a: string) => a === '127.0.0.1'; // stands in for the public server that redirects
    for (target of ['http://169.254.169.254/latest/meta-data/', `http://[::1]:${port}/`, 'http://metadata.example/']) {
      const lookup = resolvesTo('169.254.169.254');
      expect(await call(`http://127.0.0.1:${port}/`, { isPublic, lookup })).toMatchObject({ ok: false, blocked: expect.stringContaining('private or reserved address') });
    }
    expect(hits).toHaveLength(3);
  });

  it('says nothing about the address to the model', async () => {
    const out = await call('http://10.1.2.3/admin');
    expect(JSON.stringify(out.result)).not.toContain('10.1.2.3');
  });

  it('stops reading a reply over 1 MB, counting decompressed bytes', async () => {
    const port = await serve((_q, s) => s.writeHead(200, { 'Content-Encoding': 'gzip' }).end(gzipSync(Buffer.alloc(5 * 1024 * 1024, 'a'))));
    const out = await call(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    expect(out).toMatchObject({ ok: false, result: { error: 'The tool replied with more than 1 MB.' } });
    expect(out.blocked).toBeUndefined();
  });

  describe('when private addresses are allowed, as every public call works', () => {
    const open = { allowPrivate: true };

    it('posts the signed payload on any port and parses the reply', async () => {
      const port = await serve((_q, s) => s.end('{"stays":[1]}'));
      expect(await call(`http://127.0.0.1:${port}/hook`, open)).toEqual({ ok: true, status: 200, result: { stays: [1] } });
      expect(JSON.parse(hits[0]!.body)).toEqual({ tool: 'lookup', args: { q: 1 }, tenantId: 'org', tokenId: 'key' });
      expect(hits[0]).toMatchObject({ method: 'POST', url: '/hook', headers: { 'content-type': 'application/json', 'user-agent': 'aivoy-webhook/1.0', 'x-aivoy-request-id': 'run' } });
      expect(hits[0]!.headers['x-aivoy-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    });

    it('still follows redirects, repeating the payload on 307', async () => {
      const port = await serve((q, s) => (q.url === '/a' ? s.writeHead(307, { Location: '/b' }).end() : s.end('"done"')));
      expect(await call(`http://127.0.0.1:${port}/a`, open)).toMatchObject({ ok: true, result: 'done' });
      expect(hits[1]).toMatchObject({ method: 'POST', url: '/b', body: hits[0]!.body });
    });

    it('returns error replies, text and connection failures as before', async () => {
      const port = await serve((q, s) => (q.url === '/404' ? s.writeHead(404).end('{"code":"none"}') : s.end('plain')));
      expect(await call(`http://127.0.0.1:${port}/404`, open)).toEqual({ ok: false, status: 404, result: { error: { code: 'none' } } });
      expect(await call(`http://127.0.0.1:${port}/`, open)).toEqual({ ok: true, status: 200, result: 'plain' });
      const down = await call('http://127.0.0.1:1/', open);
      expect(down).toMatchObject({ ok: false, status: 0 });
      expect(down.blocked).toBeUndefined();
    });

    it('stops when the run is cancelled', async () => {
      const port = await serve(() => undefined);
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('cancelled')), 50);
      expect(await call(`http://127.0.0.1:${port}/`, open, ac.signal)).toMatchObject({ ok: false, status: 0 });
    });
  });
});
