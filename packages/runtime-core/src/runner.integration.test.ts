/**
 * Run lifecycle against a real Postgres: detached runs, the step log, resume
 * from Last-Event-ID, client tool pause and resume, cancel across instances,
 * drain, wall time and the stale-run sweeper. Needs TEST_DATABASE_URL.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { schema, type Database } from '@aivoy/db';
import type { ModelEvent } from '@aivoy/llm';
import { createLogger } from '@aivoy/observability';
import type { RunEvent } from '@aivoy/protocol';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryBus, PostgresBus, type EventBus } from '@aivoy/bus';
import type { ChatContext } from './context';
import { RuntimeError } from './context';
import { followRun } from './follow';
import { RunManager, type RunManagerOptions } from './runner';
import { collect, finishEvent, freshDatabase, toolFinish, reply, scriptedModel, seedContext, silentLogger, TEST_DATABASE_URL, until, usageEvent, weatherTool } from './test-support';

const types = (events: { event: RunEvent }[]) => events.map((e) => e.event.type);

describe.skipIf(!TEST_DATABASE_URL)('RunManager', () => {
  let database: Database;
  let bus: EventBus;

  beforeAll(async () => {
    database = (await freshDatabase('runs')).database;
    bus = new MemoryBus();
  });

  afterAll(async () => {
    await database?.close();
  });

  function manager(script: Parameters<typeof scriptedModel>[0], over: Partial<RunManagerOptions> = {}) {
    const model = scriptedModel(script);
    const invoked: string[] = [];
    const m = new RunManager({
      db: database.db,
      bus,
      model: model.port,
      logger: silentLogger,
      invokeTool: async (_ctx, tool) => {
        invoked.push(tool.name);
        return { ok: true, result: { tempC: 31 } };
      },
      ...over,
    });
    return { m, model, invoked };
  }

  async function conversation(m: RunManager, ctx: ChatContext) {
    return m.store.createConversation({ organizationId: ctx.organization.id, environmentId: ctx.environment.id, keyId: ctx.key.id, sessionId: 'sess-1' });
  }

  it('refuses a tool on a private address: the run goes on, the log names the tool, the visitor sees no address', async () => {
    const hits: string[] = [];
    const server = createServer((q, s) => (hits.push(q.url!), s.end('"secret"')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const tool = { ...weatherTool, webhookUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
    const ctx = await seedContext(database, { tools: [tool] });
    const script = (): Parameters<typeof scriptedModel>[0] => [[{ type: 'tool-call', id: 'c1', name: 'getWeather', args: {} }, usageEvent, toolFinish], reply('Sorry.')];
    const logs: string[] = [];
    const logger = createLogger({ level: 'warn', write: (line) => void logs.push(line) });
    const run = async (over: Partial<RunManagerOptions>) => {
      const { m } = manager(script(), { invokeTool: undefined, logger, ...over });
      const { runId } = await m.startTurn(ctx, (await conversation(m, ctx)).id, 'Weather?', []);
      return JSON.stringify(await collect(followRun(m.store, bus, runId, 0)));
    };
    try {
      const events = await run({});
      expect(events).toContain('"reason":"stop"');
      expect(events).not.toContain('127.0.0.1');
      expect(hits).toEqual([]);
      expect(logs.join('')).toMatch(/webhook\.blocked.*getWeather.*AIVOY_WEBHOOK_ALLOW_PRIVATE/);

      await run({ webhookAllowPrivate: true });
      expect(hits).toEqual(['/']);
    } finally {
      server.close();
    }
  });

  it('runs a turn detached, logs every event, stores the turn and records usage', async () => {
    const ctx = await seedContext(database);
    const { m, invoked } = manager([
      [{ type: 'tool-call', id: 'c1', name: 'getWeather', args: { city: 'Goa' } }, usageEvent, toolFinish],
      reply('It is 31°C in Goa.'),
    ]);
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'Weather in Goa?', []);
    const events = await collect(followRun(m.store, bus, runId, 0));

    expect(types(events)).toEqual(['run.started', 'tool.started', 'tool.completed', 'message.delta', 'run.completed']);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.at(-1)!.event).toEqual({ type: 'run.completed', reason: 'stop', usage: { inputTokens: 24, outputTokens: 16 } });
    expect(invoked).toEqual(['getWeather']);

    const run = await m.store.getRun(runId);
    expect(run).toMatchObject({ status: 'completed', stopReason: 'stop', steps: 1, inputTokens: 24, outputTokens: 16, costMicros: 80, state: null, source: 'v2' });
    expect(run!.finishedAt).toBeInstanceOf(Date);

    const display = await m.store.displayMessages(convo.id);
    expect(display.map((x) => x.role)).toEqual(['user', 'assistant']);
    expect(display[1]!.parts).toEqual([
      { type: 'tool', callId: 'c1', name: 'getWeather', status: 'ok', display: { renderAs: null } },
      { type: 'text', text: 'It is 31°C in Goa.' },
    ]);

    const [usage] = await database.db.select().from(schema.usageEvents).where(eq(schema.usageEvents.keyId, ctx.key.id));
    // usage_events stores $0.00001 units: 80 micro-dollars is 8.
    expect(usage).toMatchObject({ inputTokens: 24, outputTokens: 16, toolCallCount: 1, costMicroCents: 8n });
  });

  it('replays only the events after Last-Event-ID', async () => {
    const ctx = await seedContext(database);
    const { m } = manager([reply('one two three')]);
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'hi', []);
    await collect(followRun(m.store, bus, runId, 0));
    const tail = await collect(followRun(m.store, bus, runId, 1));
    expect(types(tail)).toEqual(['message.delta', 'run.completed']);
  });

  it('coalesces text deltas: the first goes out at once, the rest in batches', async () => {
    const ctx = await seedContext(database);
    const words = Array.from({ length: 200 }, (_, i) => `w${i} `);
    const { m } = manager([[...words.map((text): ModelEvent => ({ type: 'text-delta', text })), usageEvent, finishEvent]], { coalesce: { ms: 1_000, chars: 256 } });
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'talk', []);
    const events = await collect(followRun(m.store, bus, runId, 0));
    const deltas = events.filter((e) => e.event.type === 'message.delta').map((e) => (e.event as { text: string }).text);
    expect(deltas[0]).toBe('w0 ');
    expect(deltas.join('')).toBe(words.join(''));
    expect(deltas.length).toBeLessThan(10);
    expect((await m.store.getRun(runId))!.firstTokenMs).not.toBeNull();
  });

  it('pauses on a client tool and resumes on its results, exactly once', async () => {
    const ctx = await seedContext(database);
    const { m } = manager([
      [{ type: 'tool-call', id: 'loc1', name: 'getLocation', args: {} }, usageEvent, toolFinish],
      reply('You are in Goa.'),
    ]);
    const convo = await conversation(m, ctx);
    const clientTools = [{ name: 'getLocation', description: 'Browser location', parameters: {} }];
    const { runId } = await m.startTurn(ctx, convo.id, 'Where am I?', clientTools);
    const first = await collect(followRun(m.store, bus, runId, 0));
    expect(types(first)).toEqual(['run.started', 'client_tool.requested', 'run.completed']);
    expect(first.at(-1)!.event).toMatchObject({ reason: 'awaiting_client_tool' });
    expect(await m.store.getRun(runId)).toMatchObject({ status: 'awaiting_client_tool', state: { pending: [{ id: 'loc1', name: 'getLocation' }], rounds: 1, clientTools } });
    expect(await m.store.activeRunFor(convo.id)).toBe(runId);

    await expect(m.resume(ctx, runId, [{ callId: 'other', output: {}, isError: false }])).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    const { afterSeq } = await m.resume(ctx, runId, [{ callId: 'loc1', output: { city: 'Goa' }, isError: false }]);
    expect(afterSeq).toBe(first.at(-1)!.seq);
    const rest = await collect(followRun(m.store, bus, runId, afterSeq));
    expect(types(rest)).toEqual(['message.delta', 'run.completed']);
    expect(rest.at(-1)!.event).toEqual({ type: 'run.completed', reason: 'stop', usage: { inputTokens: 24, outputTokens: 16 } });
    expect(await m.store.getRun(runId)).toMatchObject({ status: 'completed', state: null });

    const turns = await m.store.history(convo.id);
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    await expect(m.resume(ctx, runId, [{ callId: 'loc1', output: {}, isError: false }])).rejects.toMatchObject({ code: 'run_not_resumable', status: 409 });

    // One usage row for the whole turn, recorded when it finished.
    const rows = await database.db.select().from(schema.usageEvents).where(eq(schema.usageEvents.keyId, ctx.key.id));
    expect(rows).toHaveLength(1);
  });

  it('rejects a second message while a run is active', async () => {
    const ctx = await seedContext(database);
    const { m } = manager(['block']);
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'first', []);
    const second = await m.startTurn(ctx, convo.id, 'second', []).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(RuntimeError);
    expect(second).toMatchObject({ code: 'invalid_request', status: 409 });
    // The rejected message was not stored.
    expect((await m.store.history(convo.id)).map((t) => t.role === 'user' && t.text)).toEqual(['first']);
    await m.cancel(runId);
    await collect(followRun(m.store, bus, runId, 0));
  });

  it('cancels a run that executes on another instance through the Postgres bus', async () => {
    const ctx = await seedContext(database);
    const busA = new PostgresBus(database);
    const busB = new PostgresBus(database);
    await Promise.all([busA.start(), busB.start()]);
    try {
      const a = new RunManager({ db: database.db, bus: busA, model: scriptedModel(['block']).port, logger: silentLogger });
      const b = new RunManager({ db: database.db, bus: busB, model: scriptedModel([]).port, logger: silentLogger });
      const convo = await conversation(a, ctx);
      const { runId } = await a.startTurn(ctx, convo.id, 'long one', []);
      await until(async () => (await a.store.lastSeq(runId)) >= 2);
      await b.cancel(runId);
      const events = await collect(followRun(b.store, busB, runId, 0));
      expect(events.at(-1)!.event).toMatchObject({ type: 'run.completed', reason: 'cancelled' });
      expect(await a.store.getRun(runId)).toMatchObject({ status: 'cancelled', stopReason: 'cancelled' });
      // The partial answer stays in the log but no assistant turn is stored.
      expect((await a.store.history(convo.id)).map((t) => t.role)).toEqual(['user']);
    } finally {
      await Promise.all([busA.stop(), busB.stop()]);
    }
  });

  it('cancels a paused run directly', async () => {
    const ctx = await seedContext(database);
    const { m } = manager([[{ type: 'tool-call', id: 'l', name: 'getLocation', args: {} }, usageEvent, toolFinish]]);
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'hi', [{ name: 'getLocation', description: '', parameters: {} }]);
    const first = await collect(followRun(m.store, bus, runId, 0));
    await m.cancel(runId);
    const rest = await collect(followRun(m.store, bus, runId, first.at(-1)!.seq));
    expect(rest.map((e) => e.event)).toEqual([{ type: 'run.completed', reason: 'cancelled', usage: { inputTokens: 12, outputTokens: 8 } }]);
    expect(await m.store.activeRunFor(convo.id)).toBeNull();
  });

  it('fails in-flight runs with shutdown when the drain times out', async () => {
    const ctx = await seedContext(database);
    const { m } = manager(['block']);
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'hi', []);
    await until(async () => (await m.store.lastSeq(runId)) >= 2);
    await m.drain(50);
    expect(m.inFlight).toBe(0);
    const events = await collect(followRun(m.store, bus, runId, 0));
    expect(events.slice(-2).map((e) => e.event)).toEqual([
      { type: 'error', code: 'shutdown', message: expect.any(String), retryable: true },
      { type: 'run.completed', reason: 'error', usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(await m.store.getRun(runId)).toMatchObject({ status: 'failed', errorCode: 'shutdown' });
    await expect(m.startTurn(ctx, convo.id, 'again', [])).rejects.toMatchObject({ code: 'shutdown', status: 503 });
  });

  it('stops a run that exceeds its wall time', async () => {
    const ctx = await seedContext(database);
    const { m } = manager(['block'], { maxWallMs: 100 });
    const convo = await conversation(m, ctx);
    const { runId } = await m.startTurn(ctx, convo.id, 'hi', []);
    const events = await collect(followRun(m.store, bus, runId, 0));
    expect(events.at(-2)!.event).toMatchObject({ type: 'error', code: 'budget_exceeded' });
    expect(await m.store.getRun(runId)).toMatchObject({ status: 'failed', stopReason: 'budget', errorCode: 'budget_exceeded' });
  });

  it('sweeps runs whose instance died and ends their followers', async () => {
    const ctx = await seedContext(database);
    const { m } = manager([], { maxWallMs: 1_000, staleGraceMs: 1_000 });
    const lost = await m.store.createRun({ organizationId: ctx.organization.id, environmentId: ctx.environment.id, conversationId: null, keyId: ctx.key.id, versionId: ctx.release.versionId, source: 'v2' });
    // Backdate before writing steps: a run's created_at is its steps' partition key and never changes after.
    await database.db.update(schema.runs).set({ createdAt: sql`now() - interval '1 hour'` }).where(eq(schema.runs.id, lost.id));
    await m.store.appendSteps(lost.id, [{ seq: 1, event: { type: 'run.started', runId: lost.id, conversationId: null } }]);

    const follower = collect(followRun(m.store, bus, lost.id, 1, { pollMs: 50 }));
    expect(await m.sweepStale()).toBeGreaterThanOrEqual(1);
    const events = await follower;
    expect(events.map((e) => e.event.type)).toEqual(['error', 'run.completed']);
    expect(await m.store.getRun(lost.id)).toMatchObject({ status: 'failed', errorCode: 'lost' });
    expect(await m.sweepStale()).toBe(0);
  });

  it('runs a v1 request over inline history without storing messages, and never stays paused', async () => {
    const ctx = await seedContext(database);
    const { m, model } = manager([[{ type: 'tool-call', id: 'g', name: 'getLocation', args: {} }, usageEvent, toolFinish]]);
    const { runId } = await m.startInline(ctx, [{ role: 'user', text: 'Where am I?' }], [{ name: 'getLocation', description: '', parameters: {} }]);
    const events = await collect(followRun(m.store, bus, runId, 0));
    expect(types(events)).toEqual(['run.started', 'client_tool.requested', 'run.completed']);
    expect(model.requests[0]!.messages).toEqual([{ role: 'user', text: 'Where am I?' }]);
    expect(await m.store.getRun(runId)).toMatchObject({ status: 'completed', stopReason: 'awaiting_client_tool', source: 'v1', conversationId: null, state: null });
  });
});
