import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { proxyAdapter } from '../adapters/proxy';
import { MessageBubble } from '../ui/MessageBubble';
import { createElement } from 'react';
import { delta, done, FakeServer, MemoryStorage } from '../v2/fake-server';
import { V2Client } from '../v2/client';
import { V2Engine } from '../v2/engine';
import { ConciergeProvider, useConciergeContext } from './ConciergeProvider';
import { createConciergeStore } from './store';
import { runTurn } from './engine';
import { Readiness } from './readiness';
import { ToolRegistry } from './toolRegistry';
import type { Message } from './types';

const READY = 'https://c.example/embed/v1/ready';
const CHAT = 'https://c.example/embed/v1/chat';

/** `probes` are the answers to "is it up?", the last one repeating. */
function setup(probes: (boolean | 'missing' | 'offline')[]) {
  const log: string[] = [];
  let now = 0;
  let chatStatus = 200;
  const doFetch: typeof fetch = async (input) => {
    const url = String(input);
    log.push(url === READY ? 'probe' : 'chat');
    if (url !== READY) return new Response('ok', { status: chatStatus });
    const next = probes.length > 1 ? probes.shift()! : probes[0]!;
    if (next === 'offline') throw new TypeError('Failed to fetch');
    return next === 'missing' ? new Response('no', { status: 404 }) : Response.json({ ready: next });
  };
  const readiness = new Readiness({ url: READY, fetch: doFetch, now: () => now, sleep: async (ms) => void (now += ms) });
  const seen: boolean[] = [];
  readiness.subscribe(() => seen.push(readiness.waking()));
  return { readiness, log, seen, advance: (ms: number) => (now += ms), setChatStatus: (s: number) => (chatStatus = s) };
}

describe('Readiness', () => {
  it('waits until the service is up, then sends the request once', async () => {
    const { readiness, log, seen } = setup([false, false, true]);
    expect((await readiness.fetch(CHAT)).status).toBe(200);
    expect(log).toEqual(['probe', 'probe', 'probe', 'chat']);
    expect(seen).toEqual([true, false]);
  });

  it('says nothing about waking when the service is up, and asks again only after a quiet time', async () => {
    const { readiness, log, seen, advance } = setup([true]);
    await Promise.all([readiness.fetch(CHAT), readiness.fetch(CHAT)]);
    advance(4 * 60_000);
    await readiness.fetch(CHAT);
    expect(log).toEqual(['probe', 'chat', 'chat', 'chat']);
    advance(6 * 60_000);
    await readiness.fetch(CHAT);
    expect(log.slice(4)).toEqual(['probe', 'chat']);
    expect(seen).toEqual([]);
  });

  it('asks again after a gateway error', async () => {
    const { readiness, log, setChatStatus } = setup([true]);
    setChatStatus(502);
    await readiness.fetch(CHAT);
    await readiness.fetch(CHAT);
    expect(log).toEqual(['probe', 'chat', 'probe', 'chat']);
  });

  it('gives up after three minutes, for every waiting request, and can try again later', async () => {
    const { readiness, log, seen, advance } = setup([false]);
    await expect(readiness.fetch(CHAT)).rejects.toThrow(/not available right now/);
    const probes = log.length;
    await expect(readiness.fetch(CHAT)).rejects.toThrow(/not available right now/);
    expect(log).toHaveLength(probes);
    expect(log).not.toContain('chat');
    expect(seen).toEqual([true, false]);
    advance(11_000);
    await expect(readiness.check()).rejects.toThrow();
    expect(log.length).toBeGreaterThan(probes);
  });

  it.each(['missing', 'offline'] as const)('does not hold requests back when the check itself is %s', async (answer) => {
    const { readiness, log } = setup([answer]);
    await readiness.fetch(CHAT);
    expect(log).toEqual(['probe', 'chat']);
  });

  it('v1: stopping while it wakes ends quietly, without an error bubble or a request', async () => {
    let probes = 0;
    const log: string[] = [];
    const readiness = new Readiness({ url: READY, sleep: () => new Promise(() => {}), fetch: async (input) => { log.push(String(input)); probes++; return Response.json({ ready: false }); } });
    const adapter = proxyAdapter({ url: CHAT, fetch: readiness.fetch });
    const controller = new AbortController();
    let last: Message | undefined;
    const finalized: string[] = [];
    const turn = runTurn([{ id: 'u', role: 'user', parts: [{ kind: 'text', text: 'hi' }], createdAt: 0 }], { adapter, registry: new ToolRegistry([]), context: {}, assistant: { name: 'A' }, emit: () => {} }, { upsertAssistant: (m) => (last = m), finalize: (id) => finalized.push(id) }, controller.signal);
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await turn;
    expect(last!.parts).toEqual([]);
    expect(finalized).toEqual([last!.id]);
    expect(log).toEqual([READY]);
    expect(probes).toBe(1);
  });

  /** A v2 client on `host`, whose console answers `probes` when asked if chat is up. */
  function v2(host: string, probes: boolean[]) {
    const server = new FakeServer();
    const asked: string[] = [];
    const client = new V2Client({
      host,
      publishableKey: 'pk_test_k',
      storage: new MemoryStorage(),
      now: () => server.now,
      sleep: async (ms) => void (server.now += ms),
      fetch: async (input, init) => {
        const url = String(input);
        if (!url.endsWith('/v1/ready')) return server.fetch(url.replace('/embed', ''), init);
        asked.push(url);
        return Response.json({ ready: probes.length > 1 ? probes.shift() : probes[0] });
      },
    });
    const store = createConciergeStore();
    const engine = new V2Engine({ client, store, registry: new ToolRegistry([]), context: {}, emit: () => {}, storage: new MemoryStorage(), storageKey: 'k' });
    return { server, asked, client, store, engine };
  }

  it('v2: wakes the service at page load, and sends a message once it is up', async () => {
    const { server, asked, client, store, engine } = v2('https://c.example/embed/', [false, false, true]);
    const seen: boolean[] = [];
    client.readiness!.subscribe(() => seen.push(client.readiness!.waking()));
    server.turns.push({ events: [delta('Hello'), done()] });
    void engine.hydrate();
    expect(asked).toEqual([READY]);
    await engine.send('hi');
    expect(asked).toHaveLength(3);
    expect(seen).toEqual([true, false]);
    expect(server.log.filter((l) => l.endsWith('/messages'))).toHaveLength(1);
    expect(store.getState().messages.at(-1)!.parts).toEqual([{ kind: 'text', text: 'Hello' }]);
  });

  it('v2: asks nothing when the host is the runtime, which cannot wake itself', async () => {
    const { server, asked, client, engine } = v2('https://chat.example', [false]);
    server.turns.push({ events: [delta('Hello'), done()] });
    await engine.hydrate();
    await engine.send('hi');
    expect(client.readiness).toBeNull();
    expect(asked).toEqual([]);
  });

  it('v2: the widget shows what its client knows, unless it is given another', () => {
    const { client } = v2('https://c.example/embed', [true]);
    const own = new Readiness({ url: READY });
    const used = (readiness?: Readiness) => {
      let value: unknown;
      const Probe = () => ((value = useConciergeContext().readiness), null);
      renderToStaticMarkup(createElement(ConciergeProvider, { cloud: { client, storageKey: 'k' }, assistant: { name: 'A' }, readiness, children: createElement(Probe) }));
      return value;
    };
    expect(used()).toBe(client.readiness);
    expect(used(own)).toBe(own);
  });

  it('tells the visitor under the waiting message only', () => {
    const html = (message: Partial<Message>, waking: boolean) => renderToStaticMarkup(createElement(MessageBubble, { waking, message: { id: 'a', role: 'assistant', parts: [], createdAt: 0, ...message } }));
    expect(html({ pending: true }, true)).toContain('Waking up, this can take a minute');
    expect(html({ pending: true }, false)).not.toContain('Waking up');
    expect(html({ pending: false, parts: [{ kind: 'text', text: 'Old' }] }, true)).not.toContain('Waking up');
  });
});
