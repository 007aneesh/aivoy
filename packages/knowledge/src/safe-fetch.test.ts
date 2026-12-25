import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createSafeFetch } from './safe-fetch';

let server: Server | null = null;
let hits = 0;
async function serve(handler: RequestListener): Promise<number> {
  hits = 0;
  server = createServer((req, res) => {
    hits++;
    handler(req, res);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r(null)));
  server = null;
});

/** Name resolution under the test's control, as an attacker's DNS would be. */
const resolver = (...answers: string[][]) => {
  let n = 0;
  return ((_host: string, _opts: object, cb: (e: null, a: { address: string; family: number }[]) => void) => {
    const list = answers[Math.min(n++, answers.length - 1)]!;
    cb(null, list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  }) as never;
};
const max = { maxBytes: 1024 * 1024 };

describe('createSafeFetch', () => {
  it('refuses a public name that resolves to a private address, without connecting', async () => {
    await serve((_q, s) => s.end('secret'));
    for (const answer of [['127.0.0.1'], ['169.254.169.254'], ['93.184.216.34', '10.0.0.1'], ['::1']]) {
      await expect(createSafeFetch({ lookup: resolver(answer) })('http://metadata.example/', max)).rejects.toThrow(/private or reserved address/);
    }
    expect(hits).toBe(0);
  });

  it('connects to the address it checked: the name is resolved once per connection', async () => {
    // Rebinding needs a second lookup between the check and the connection. Nothing listens on the second answer.
    const port = await serve((_q, s) => s.end('first answer'));
    let lookups = 0;
    const answers = resolver(['127.0.0.1'], ['127.0.0.2']) as unknown as (...args: unknown[]) => void;
    const lookup = ((...args: unknown[]) => {
      lookups++;
      answers(...args);
    }) as never;
    const page = await createSafeFetch({ allowPrivate: true, lookup })(`http://rebind.example:${port}/`, max);
    expect(new TextDecoder().decode(page.body)).toBe('first answer');
    expect(lookups).toBe(1);
  });

  it('checks the target of a redirect like the first address', async () => {
    const port = await serve((_q, s) => s.writeHead(302, { Location: 'file:///etc/passwd' }).end());
    await expect(createSafeFetch({ allowPrivate: true })(`http://127.0.0.1:${port}/`, max)).rejects.toThrow('Only http and https');
    expect(hits).toBe(1);
  });

  it('stops at the size limit, counting decompressed bytes, and at too many redirects', async () => {
    const port = await serve((q, s) => {
      if (q.url === '/loop') return s.writeHead(302, { Location: '/loop' }).end();
      s.writeHead(200, { 'Content-Encoding': 'gzip' }).end(gzipSync(Buffer.alloc(5 * 1024 * 1024)));
    });
    const fetch = createSafeFetch({ allowPrivate: true });
    await expect(fetch(`http://127.0.0.1:${port}/bomb`, max)).rejects.toThrow('larger than 1 MB');
    await expect(fetch(`http://127.0.0.1:${port}/loop`, max)).rejects.toThrow('redirects too many times');
  });

  it('gives up on a server that never finishes', async () => {
    const port = await serve((_q, s) => void s.writeHead(200).write('x'));
    await expect(createSafeFetch({ allowPrivate: true, timeoutMs: 300 })(`http://127.0.0.1:${port}/`, max)).rejects.toThrow();
  });

  it('returns the final address, type and body', async () => {
    const port = await serve((q, s) => (q.url === '/a' ? s.writeHead(301, { Location: '/b' }).end() : s.writeHead(200, { 'Content-Type': 'text/HTML; charset=utf-8' }).end('hi')));
    const page = await createSafeFetch({ allowPrivate: true })(`http://127.0.0.1:${port}/a`, max);
    expect(page).toMatchObject({ url: `http://127.0.0.1:${port}/b`, status: 200, contentType: 'text/html' });
    expect(new TextDecoder().decode(page.body)).toBe('hi');
  });
});
