import { describe, expect, it } from 'vitest';
import { V2Client, V2Error, type StreamedEvent } from './client';
import { delta, done, FakeServer, MemoryStorage } from './fake-server';

const PK = 'pk_test_widget_key';

function setup(over: { getUserToken?: () => string | null; storage?: MemoryStorage } = {}) {
  const server = new FakeServer();
  const storage = over.storage ?? new MemoryStorage();
  const sleeps: number[] = [];
  const make = () =>
    new V2Client({
      host: 'https://chat.example/',
      publishableKey: PK,
      storage,
      fetch: server.fetch,
      now: () => server.now,
      sleep: async (ms) => void sleeps.push(ms),
      getUserToken: over.getUserToken,
    });
  return { server, storage, sleeps, client: make(), make };
}

async function collect(it: AsyncIterable<StreamedEvent>) {
  const out: StreamedEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const signal = () => new AbortController().signal;

describe('V2Client sessions', () => {
  it('starts a session once and reuses it after a reload', async () => {
    const { server, client, make } = setup();
    const config = await client.connect();
    expect(config.assistant.name).toBe('Test Bot');
    await client.createConversation();
    const reloaded = make();
    await reloaded.createConversation();
    expect(reloaded.sessionId).toBe(client.sessionId);
    expect(server.log.filter((l) => l === 'POST /v2/session')).toHaveLength(1);
  });

  it('renews the token before it expires, and starts over when the session ended', async () => {
    const { server, client } = setup();
    await client.connect();
    const first = client.sessionId;
    server.now += 14.5 * 60_000; // inside the renewal window
    await client.createConversation();
    expect(server.log).toContain('POST /v2/session/refresh');
    expect(client.sessionId).toBe(first);

    server.sessions.get(first!)!.ended = true;
    server.now += 15 * 60_000;
    await client.createConversation();
    expect(client.sessionId).not.toBe(first);
  });

  it('renews once and retries a request that got 401', async () => {
    const { server, client } = setup();
    await client.connect();
    // The server forgot the token (for example it rotated): the next call gets 401.
    server.tokens.clear();
    server.sessions.get(client.sessionId!)!.ended = true;
    await client.createConversation();
    expect(server.log.slice(-4)).toEqual(['POST /v2/conversations', 'POST /v2/session/refresh', 'POST /v2/session', 'POST /v2/conversations']);
  });

  it('reports server errors with their code and Retry-After', async () => {
    const { server, client } = setup();
    await client.connect();
    server.rateLimitOnce = 12;
    const error = await client.createConversation().catch((e) => e);
    expect(error).toBeInstanceOf(V2Error);
    expect(error).toMatchObject({ code: 'rate_limited', status: 429, retryable: true, retryAfterSec: 12 });
  });

  it('identifies the visitor from getUserToken, and starts over as them on a shared computer', async () => {
    let user: string | null = null;
    const { server, client } = setup({ getUserToken: () => user });
    await client.connect();
    expect(client.userId).toBeNull();
    user = 'user:alice';
    await client.identify();
    expect(client.userId).toBe('alice');
    const aliceSession = client.sessionId;

    user = 'user:bob';
    await client.identify();
    expect(client.userId).toBe('bob');
    expect(client.sessionId).not.toBe(aliceSession);
    expect(server.log.filter((l) => l === 'POST /v2/session')).toHaveLength(2);
  });

  it('forgets the session on logout', async () => {
    const { client, storage } = setup();
    await client.connect();
    client.logout();
    expect(client.sessionId).toBeNull();
    expect(storage.length).toBe(0);
  });
});

describe('V2Client streams', () => {
  it('streams a run and ends at run.completed', async () => {
    const { server, client } = setup();
    const convo = await client.createConversation();
    server.turns.push({ events: [delta('Hello'), delta(' there'), done()] });
    const events = await collect(client.sendMessage(convo.id, 'hi', [], signal()));
    expect(events.map((e) => [e.seq, e.event.type])).toEqual([
      [1, 'run.started'],
      [2, 'message.delta'],
      [3, 'message.delta'],
      [4, 'run.completed'],
    ]);
  });

  it('reconnects a dropped stream from the last event, without duplicates', async () => {
    const { server, client, sleeps } = setup();
    const convo = await client.createConversation();
    server.turns.push({ events: [delta('a'), delta('b'), delta('c'), done()] });
    server.dropAfter = 2;
    server.dropCount = 1;
    const events = await collect(client.sendMessage(convo.id, 'hi', [], signal()));
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(server.lastEventIds).toEqual(['2']);
    expect(sleeps).toEqual([500]);
  });

  it('gives up after repeated drops with a retryable error', async () => {
    const { server, client, sleeps } = setup();
    const convo = await client.createConversation();
    server.turns.push({ events: [delta('a'), delta('b'), done()] });
    server.dropAfter = 0;
    server.dropCount = 99;
    // The first frame (run.started) never arrives, but the run id comes from the response header.
    const error = await collect(client.sendMessage(convo.id, 'hi', [], signal())).catch((e) => e);
    expect(error).toMatchObject({ code: 'internal', retryable: true });
    expect(sleeps).toEqual([500, 1000, 2000, 4000]);
  });

  it('skips events it does not know, so a newer server does not break it', async () => {
    const { server, client } = setup();
    const convo = await client.createConversation();
    server.turns.push({ events: [{ type: 'run.thinking' } as never, delta('ok'), done()] });
    const events = await collect(client.sendMessage(convo.id, 'hi', [], signal()));
    expect(events.map((e) => e.event.type)).toEqual(['run.started', 'message.delta', 'run.completed']);
  });

  it('posts client tool results and streams the rest of the run', async () => {
    const { server, client } = setup();
    const convo = await client.createConversation();
    server.turns.push({ events: [{ type: 'client_tool.requested', callId: 'c1', name: 'getLocation', args: {} }, done('awaiting_client_tool')] });
    server.turns.push({ events: [delta('You are in Goa'), done()] });
    const first = await collect(client.sendMessage(convo.id, 'where am I', [{ name: 'getLocation', description: '', parameters: {} }], signal()));
    const runId = (first[0]!.event as { runId: string }).runId;
    const rest = await collect(client.submitToolResults(runId, [{ callId: 'c1', output: { city: 'Goa' }, isError: false }], signal()));
    expect(rest.map((e) => [e.seq, e.event.type])).toEqual([
      [4, 'message.delta'],
      [5, 'run.completed'],
    ]);
    expect(server.received).toEqual([[{ callId: 'c1', output: { city: 'Goa' }, isError: false }]]);
  });
});
