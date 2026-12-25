import { describe, expect, it } from 'vitest';
import { createConciergeStore } from '../core/store';
import { ToolRegistry } from '../core/toolRegistry';
import type { ConciergeEvent, Tool } from '../core/types';
import { V2Client } from './client';
import { V2Engine } from './engine';
import { delta, done, FakeServer, MemoryStorage } from './fake-server';

function setup(tools: Tool[] = [], shared?: { server: FakeServer; storage?: MemoryStorage }, user?: () => string | null, via: (server: FakeServer) => typeof fetch = (s) => s.fetch) {
  const server = shared?.server ?? new FakeServer();
  const storage = shared?.storage ?? new MemoryStorage();
  const client = new V2Client({ host: 'https://chat.example', publishableKey: 'pk_test_k', storage, fetch: via(server), now: () => server.now, sleep: async () => {}, getUserToken: user });
  const store = createConciergeStore();
  const events: ConciergeEvent[] = [];
  const engine = new V2Engine({ client, store, registry: new ToolRegistry(tools), context: { page: 'home' }, emit: (e) => events.push(e), storage, storageKey: 'pk_test_k' });
  const texts = () => store.getState().messages.map((m) => `${m.role}:${m.parts.map((p) => (p.kind === 'text' ? p.text : p.kind === 'card' ? `[${p.card.type}]` : `!${p.error}`)).join('|')}`);
  return { server, storage, client, store, engine, events, texts };
}

describe('V2Engine', () => {
  it('sends a message and streams the answer into one assistant message', async () => {
    const { server, store, engine, events, texts } = setup();
    server.turns.push({ events: [delta('Hel'), delta('lo'), done()] });
    await engine.send('  hi  ');
    expect(texts()).toEqual(['user:hi', 'assistant:Hello']);
    expect(store.getState().isStreaming).toBe(false);
    expect(store.getState().messages[1]!.pending).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['message_sent', 'message_received']);
    // The server holds history: the second message sends only its own text.
    server.turns.push({ events: [delta('Again'), done()] });
    await engine.send('more');
    expect(server.log.filter((l) => l === 'POST /v2/conversations')).toHaveLength(1);
  });

  it('shows server tools as chips and their cards, and starts new text after a tool', async () => {
    const { server, store, engine, texts } = setup();
    server.turns.push({
      events: [
        delta('Looking'),
        { type: 'tool.started', callId: 't1', name: 'search', display: { renderAs: 'productCards' } },
        { type: 'tool.completed', callId: 't1', name: 'search', status: 'ok', display: { renderAs: 'productCards' } },
        { type: 'ui.part', component: 'productCards', props: { items: [1] } },
        delta('Found one'),
        done(),
      ],
    });
    await engine.send('shoes');
    expect(texts()[1]).toBe('assistant:Looking|[productCards]|Found one');
    expect(store.getState().messages[1]!.toolCalls).toEqual([{ id: 't1', name: 'search', args: undefined, status: 'done' }]);
  });

  it('puts citations where they arrive, in one text part, and restores them the same', async () => {
    const { server, storage, store, engine } = setup();
    const source = { number: 1, title: 'Pricing', headingPath: ['Plans'], url: 'https://e.com/p' };
    server.turns.push({ events: [delta('Pro is $20'), { type: 'citation', ...source }, delta(' a month.'), done()] });
    await engine.send('price?');
    const part = { kind: 'text', text: 'Pro is $20 a month.', citations: [{ ...source, offset: 10 }] };
    expect(store.getState().messages[1]!.parts).toEqual([part]);

    [...server.conversations.values()][0]!.messages[1]!.parts = [{ type: 'text', text: part.text, citations: part.citations }, { type: 'from-the-future', x: 1 }];
    const again = setup([], { server, storage });
    await again.engine.hydrate();
    expect(again.store.getState().messages[1]!.parts).toEqual([part]);
    // A part this version does not know is skipped, not shown as a broken tool.
    expect(again.store.getState().messages[1]!.toolCalls).toBeUndefined();
  });

  it('runs a browser tool the model asks for and posts its result', async () => {
    const getLocation: Tool = { name: 'getLocation', description: 'Where the visitor is', parameters: { type: 'object', properties: {} }, run: async (_args, ctx) => ({ city: 'Goa', page: ctx.context.page }) };
    const { server, store, engine, events, texts } = setup([getLocation]);
    server.turns.push({ events: [{ type: 'client_tool.requested', callId: 'c1', name: 'getLocation', args: {} }, done('awaiting_client_tool')] });
    server.turns.push({ events: [delta('You are in Goa'), done()] });
    await engine.send('where am I');
    expect(server.received).toEqual([[{ callId: 'c1', output: { city: 'Goa', page: 'home' }, isError: false }]]);
    expect(texts()[1]).toBe('assistant:You are in Goa');
    expect(store.getState().messages[1]!.toolCalls?.[0]?.status).toBe('done');
    expect(events.map((e) => e.type)).toContain('tool_result');
  });

  it('posts an error result for a tool the widget does not have', async () => {
    const { server, engine } = setup();
    server.turns.push({ events: [{ type: 'client_tool.requested', callId: 'c1', name: 'nope', args: {} }, done('awaiting_client_tool')] });
    server.turns.push({ events: [delta('Sorry'), done()] });
    await engine.send('x');
    expect(server.received).toEqual([[{ callId: 'c1', output: { error: 'Unknown tool: nope' }, isError: true }]]);
  });

  it('restores the conversation after a reload', async () => {
    const first = setup();
    first.server.turns.push({ events: [delta('Hello'), done()] });
    await first.engine.send('hi');
    const second = setup([], first);
    await second.engine.hydrate();
    expect(second.texts()).toEqual(['user:hi', 'assistant:Hello']);
  });

  it('resumes a run that was still going when the page reloaded, without duplicating it', async () => {
    const first = setup();
    // The visitor reloads after the first delta; the server keeps generating.
    first.server.turns.push({ events: [delta('Part one, ')] });
    let release!: () => void;
    first.server.hold = new Promise((r) => (release = r));
    const sending = first.engine.send('long question');
    await new Promise((r) => setTimeout(r, 0));
    const run = [...first.server.runs.values()][0]!;
    first.server.tails.set(run.id, [delta('part two'), done()]);
    // The server stored the partial answer; the restored widget must not show it twice.
    [...first.server.conversations.values()][0]!.messages.push({ id: 'partial', role: 'assistant', parts: [{ type: 'text', text: 'Part one, ' }], createdAt: new Date().toISOString() });

    first.server.hold = null;
    const second = setup([], first);
    await second.engine.hydrate();
    expect(second.texts()).toEqual(['user:long question', 'assistant:Part one, part two']);
    expect(second.server.lastEventIds).toEqual(['0']);
    release();
    await sending;
  });

  it('starts fresh when the stored conversation is gone', async () => {
    const first = setup();
    first.server.turns.push({ events: [delta('Hi'), done()] });
    await first.engine.send('hi');
    first.server.conversations.clear();
    const second = setup([], first);
    await second.engine.hydrate();
    expect(second.store.getState().messages).toEqual([]);
    second.server.turns.push({ events: [delta('New'), done()] });
    await second.engine.send('again');
    expect(second.texts()).toEqual(['user:again', 'assistant:New']);
  });

  it('shows a rate limit with when to retry, and recovers on the next message', async () => {
    const { server, store, engine, events, texts } = setup();
    server.turns.push({ events: [delta('ok'), done()] });
    // Create the session and conversation first, then hit the limit on the message.
    await (engine as unknown as { ensureConversation(): Promise<string> }).ensureConversation();
    server.rateLimitOnce = 30;
    await engine.send('hi');
    expect(texts()[1]).toBe('assistant:!Too many messages. Try again in 30 s.');
    expect(store.getState().error).toBe('Too many messages. Try again in 30 s.');
    expect(events.at(-1)).toEqual({ type: 'error', error: 'Too many messages. Try again in 30 s.' });
    await engine.send('hi again');
    expect(texts().at(-1)).toBe('assistant:ok');
    expect(store.getState().error).toBeNull();
  });

  it('stop cancels the run on the server', async () => {
    const { server, store, engine } = setup();
    server.turns.push({ events: [delta('a')] });
    server.hold = new Promise(() => {}); // the answer never finishes on its own
    const sending = engine.send('hi');
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getState().isStreaming).toBe(true);
    engine.stop();
    await sending;
    expect(server.log).toContain(`POST /v2/runs/${[...server.runs.keys()][0]}/cancel`);
    expect(store.getState().isStreaming).toBe(false);
    expect(store.getState().messages[1]!.pending).toBe(false);
    expect(store.getState().error).toBeNull();
  });

  it('clear starts a new conversation', async () => {
    const { server, store, engine } = setup();
    server.turns.push({ events: [delta('a'), done()] }, { events: [delta('b'), done()] });
    await engine.send('one');
    engine.clear();
    expect(store.getState().messages).toEqual([]);
    await engine.send('two');
    expect(server.log.filter((l) => l === 'POST /v2/conversations')).toHaveLength(2);
  });

  it("opens an identified visitor's latest conversation on a new device", async () => {
    const laptop = setup([], undefined, () => 'user:alice');
    laptop.server.turns.push({ events: [delta('Your order ships today'), done()] });
    await laptop.engine.send('where is my order');
    // A phone: same server, empty storage, same signed-in visitor.
    const phone = setup([], { server: laptop.server }, () => 'user:alice');
    await phone.client.connect();
    await phone.engine.hydrate();
    expect(phone.texts()).toEqual(['user:where is my order', 'assistant:Your order ships today']);
    // An anonymous visitor on another device sees nothing.
    const stranger = setup([], { server: laptop.server });
    await stranger.client.connect();
    await stranger.engine.hydrate();
    expect(stranger.store.getState().messages).toEqual([]);
  });

  it("after a different visitor signs in, drops the previous visitor's conversation from the screen", async () => {
    let user: string | null = 'user:alice';
    const { server, client, engine, store } = setup([], undefined, () => user);
    server.turns.push({ events: [delta('Hi Alice'), done()] });
    await engine.send('hi');
    user = 'user:bob';
    await client.identify();
    await engine.refresh();
    expect(store.getState().messages).toEqual([]);
  });

  describe('while the chat service is starting', () => {
    /** An engine whose requests wait until `wake()`. */
    function asleep(shared?: { server: FakeServer; storage?: MemoryStorage }, user?: () => string | null) {
      let wake!: () => void;
      const up = new Promise<void>((r) => (wake = r));
      const s = setup([], shared, user, (server) => async (input, init) => {
        await up;
        return server.fetch(input, init);
      });
      return { ...s, wake };
    }

    it('keeps a returning visitor\'s new message and adds it to the restored conversation', async () => {
      const first = setup();
      first.server.turns.push({ events: [delta('Hello'), done()] });
      await first.engine.send('hi');
      const second = asleep(first);
      const restoring = second.engine.hydrate();
      const sending = second.engine.send('one more thing');
      expect(second.texts()).toEqual(['user:one more thing', 'assistant:']);
      second.server.turns.push({ events: [delta('Sure'), done()] });
      second.wake();
      await Promise.all([restoring, sending]);
      expect(second.texts()).toEqual(['user:hi', 'assistant:Hello', 'user:one more thing', 'assistant:Sure']);
      expect(second.server.conversations.size).toBe(1);
      expect(second.server.log.filter((l) => l.endsWith('/messages'))).toHaveLength(2);
    });

    it('keeps the new message when the stored conversation is gone', async () => {
      const first = setup();
      first.server.turns.push({ events: [delta('Hello'), done()] });
      await first.engine.send('hi');
      first.server.conversations.clear();
      const second = asleep(first);
      const restoring = second.engine.hydrate();
      const sending = second.engine.send('again');
      second.server.turns.push({ events: [delta('New'), done()] });
      second.wake();
      await Promise.all([restoring, sending]);
      expect(second.texts()).toEqual(['user:again', 'assistant:New']);
    });

    it('a visitor who signs in during the wait gets one session, their own', async () => {
      let user: string | null = null;
      const { client, engine, server, wake } = asleep(undefined, () => user);
      const restoring = engine.hydrate();
      await new Promise((r) => setTimeout(r, 0));
      user = 'user:alice';
      const identifying = client.identify();
      wake();
      await Promise.all([restoring, identifying]);
      expect(client.userId).toBe('alice');
      expect(server.sessions.size).toBe(1);
    });

    it("a visitor who signs out during the wait does not get their session back", async () => {
      let user: string | null = 'user:alice';
      const { client, engine, storage, texts, wake } = asleep(undefined, () => user);
      const restoring = engine.hydrate();
      await new Promise((r) => setTimeout(r, 0));
      user = null;
      client.logout();
      engine.clear();
      wake();
      await restoring;
      expect(client.userId).toBeNull();
      expect(client.sessionId).toBeNull();
      expect(storage.length).toBe(0);
      await client.connect();
      expect(client.userId).toBeNull();
      expect(texts()).toEqual([]);
    });

    it('signing out while the page fetches the identity token starts no session for that person', async () => {
      let give!: (t: string) => void;
      const { client, storage } = setup([], undefined, (() => new Promise<string>((r) => (give = r))) as never);
      const connecting = client.connect().catch(() => 'refused');
      const identifying = client.identify();
      await new Promise((r) => setTimeout(r, 0));
      client.logout();
      give('user:alice');
      await new Promise((r) => setTimeout(r, 0));
      expect(client.userId).toBeNull();
      expect(storage.length).toBe(0);
      void [connecting, identifying];
    });

    it('stop ends the wait and never sends the message', async () => {
      const { engine, store, server, wake } = asleep();
      const sending = engine.send('hi');
      engine.stop();
      await sending;
      expect(store.getState().isStreaming).toBe(false);
      expect(store.getState().messages[1]).toMatchObject({ pending: false, parts: [] });
      wake();
      await new Promise((r) => setTimeout(r, 5));
      expect(server.log.filter((l) => l.endsWith('/messages'))).toHaveLength(0);
    });

    it('a conversation cleared while it loads stays cleared', async () => {
      const first = setup();
      first.server.turns.push({ events: [delta('Hello'), done()] });
      await first.engine.send('hi');
      const second = asleep(first);
      const restoring = second.engine.hydrate();
      second.engine.clear();
      second.wake();
      await restoring;
      expect(second.texts()).toEqual([]);
    });

    it("opens a signed-in visitor's latest conversation without connecting first", async () => {
      const laptop = setup([], undefined, () => 'user:alice');
      laptop.server.turns.push({ events: [delta('Ships today'), done()] });
      await laptop.engine.send('order?');
      const phone = asleep({ server: laptop.server }, () => 'user:alice');
      const restoring = phone.engine.hydrate();
      phone.wake();
      await restoring;
      expect(phone.texts()).toEqual(['user:order?', 'assistant:Ships today']);
    });
  });
});
