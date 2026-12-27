/** Cited answers through the run manager, against real Postgres. Needs TEST_DATABASE_URL. */
import { MemoryBus } from '@aivoy/bus';
import type { Database } from '@aivoy/db';
import type { ModelEvent } from '@aivoy/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatContext } from './context';
import { followRun } from './follow';
import type { KnowledgePort } from './knowledge';
import { buildSystemPrompt } from './prompt';
import { RunManager } from './runner';
import { collect, freshDatabase, reply, scriptedModel, seedContext, silentLogger, TEST_DATABASE_URL, toolFinish, usageEvent } from './test-support';

const passages = ['Pro costs $20.', 'Refunds take 14 days.'].map((content, i) => ({ id: `p${i}`, title: `Doc ${i}`, headingPath: ['Help'], url: i ? null : 'https://e.com/pricing', content, tokens: 10 }));
const call = (id: string, name: string, args = {}): ModelEvent[] => [{ type: 'tool-call', id, name, args }, usageEvent, toolFinish];

describe.skipIf(!TEST_DATABASE_URL)('answers from knowledge', () => {
  let database: Database;
  const bus = new MemoryBus();
  beforeAll(async () => {
    database = (await freshDatabase('answers')).database;
  });
  afterAll(() => database?.close());

  async function setup(mode: 'auto' | 'tool' | null, script: Parameters<typeof scriptedModel>[0], search?: KnowledgePort['search']) {
    const base = await seedContext(database);
    const ctx: ChatContext = mode ? { ...base, snapshot: { ...base.snapshot, knowledge: { collectionIds: ['c1'], mode } } } : base;
    const asked: Parameters<KnowledgePort['search']>[0][] = [];
    const model = scriptedModel(script);
    const invoked: string[] = [];
    const m = new RunManager({
      db: database.db, bus, model: model.port, logger: silentLogger,
      invokeTool: async (_c, t) => (invoked.push(t.name), { ok: true, result: {} }),
      knowledge: { search: async (req) => (asked.push(req), (search ?? (async () => ({ outcome: 'ok', passages })))(req)) },
    });
    const convo = await m.store.createConversation({ organizationId: ctx.organization.id, environmentId: ctx.environment.id, keyId: ctx.key.id, sessionId: 's' });
    const say = async (text: string, tools: { name: string; description: string; parameters: Record<string, unknown> }[] = []) => {
      const { runId } = await m.startTurn(ctx, convo.id, text, tools);
      return { runId, events: (await collect(followRun(m.store, bus, runId, 0))).map((e) => e.event) };
    };
    return { ctx, m, model, asked, invoked, convo, say };
  }

  it('answers with citations that read the same live and after a reload', async () => {
    const t = await setup('auto', [reply('Pro is $20 [[1]] a month.'), reply('14 days [[2]].')]);
    const { events } = await t.say('What does Pro cost?');
    const source = { number: 1, title: 'Doc 0', headingPath: ['Help'], url: 'https://e.com/pricing' };
    expect(events.slice(1, -1)).toEqual([
      { type: 'message.delta', text: 'Pro is $20' },
      { type: 'citation', ...source },
      { type: 'message.delta', text: ' a month.' },
    ]);
    expect((await t.m.store.displayMessages(t.convo.id))[1]!.parts).toEqual([{ type: 'text', text: 'Pro is $20 a month.', citations: [{ ...source, offset: 10 }] }]);

    // The passages go with the question. The system prompt and the history before it stay as they were, so they can be cached.
    const [first] = t.model.requests;
    const question = first!.messages.at(-1) as { text: string };
    expect(question.text).toMatch(/^<knowledge>[\s\S]*Pro costs \$20\.[\s\S]*<\/knowledge>\n\nWhat does Pro cost\?$/);
    await t.say('And refunds?');
    const [, second] = t.model.requests;
    expect(second!.system).toBe(first!.system);
    expect(second!.messages.slice(0, 2)).toEqual([{ role: 'user', text: 'What does Pro cost?' }, { role: 'assistant', text: 'Pro is $20 a month.' }]);
    expect(t.asked.map(({ query, context, organizationId, collectionIds }) => ({ query, context, organizationId, collectionIds }))).toEqual([
      { query: 'What does Pro cost?', context: undefined, organizationId: t.ctx.organization.id, collectionIds: ['c1'] },
      { query: 'And refunds?', context: 'What does Pro cost?', organizationId: t.ctx.organization.id, collectionIds: ['c1'] },
    ]);
  });

  it('changes nothing for an assistant without knowledge', async () => {
    const t = await setup(null, [reply('See [[1]].')]);
    const { events } = await t.say('hi');
    expect(events[1]).toEqual({ type: 'message.delta', text: 'See [[1]].' });
    expect(t.asked).toEqual([]);
    expect(t.model.requests[0]).toMatchObject({ system: buildSystemPrompt(t.ctx.snapshot.persona), messages: [{ role: 'user', text: 'hi' }] });
    expect(t.model.requests[0]!.tools!.map((x) => x.name)).toEqual(['getWeather']);
  });

  it('lets the model search in tool mode, without calling a webhook', async () => {
    const t = await setup('tool', [call('k1', 'search_knowledge', { query: 'Pro price' }), call('k2', 'search_knowledge', {}), reply('It is $20 [[1]].')]);
    const { events } = await t.say('What does Pro cost?');
    expect(t.asked.map((a) => [a.query, a.context])).toEqual([['Pro price', undefined]]);
    expect(t.invoked).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(['run.started', 'tool.started', 'tool.completed', 'tool.started', 'tool.completed', 'message.delta', 'citation', 'message.delta', 'run.completed']);
    expect(events.filter((e) => e.type === 'tool.completed').map((e) => (e as { status: string }).status)).toEqual(['ok', 'error']);
    expect(t.model.requests[0]!.messages).toEqual([{ role: 'user', text: 'What does Pro cost?' }]);
    expect(JSON.stringify(t.model.requests[2]!.messages)).toContain('Pro costs $20.');
  });

  it('keeps passages and numbers when a browser tool pauses the run', async () => {
    const t = await setup('auto', [[{ type: 'text-delta', text: 'Refunds: 14 days [[2]]. ' }, ...call('loc', 'getLocation')], reply('Pro is $20 [[1]], refunds as said [[2]].')]);
    const tools = [{ name: 'getLocation', description: '', parameters: {} }];
    const { runId } = await t.say('hello', tools);
    const { afterSeq } = await t.m.resume(t.ctx, runId, [{ callId: 'loc', output: {}, isError: false }]);
    await collect(followRun(t.m.store, bus, runId, afterSeq));
    expect(t.asked).toHaveLength(1);
    expect((t.model.requests[1]!.messages[0] as { text: string }).text).toContain('<knowledge>');
    const parts = (await t.m.store.displayMessages(t.convo.id))[1]!.parts;
    expect(parts.flatMap((p) => (p.type === 'text' ? (p.citations ?? []).map((c) => [c.number, c.title]) : []))).toEqual([[1, 'Doc 1'], [2, 'Doc 0'], [1, 'Doc 1']]);
  });

  it('answers without passages when search breaks, and tells the model', async () => {
    const t = await setup('auto', [reply('I cannot look that up.')], async () => {
      throw new Error('database down');
    });
    const { events } = await t.say('What does Pro cost?');
    expect(events.at(-1)).toMatchObject({ type: 'run.completed', reason: 'stop' });
    expect((t.model.requests[0]!.messages[0] as { text: string }).text).toContain('cannot be searched right now');
  });
});
