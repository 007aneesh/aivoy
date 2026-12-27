import { ModelError, type ModelEvent, type ModelPort, type ModelRequest } from '@aivoy/llm';
import type { RunEvent } from '@aivoy/protocol';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_REPLY_FALLBACK, MAX_TOOL_ROUNDS, publicError, runAgent, stableStringify, type AgentInput, type ToolOutcome } from './agent';
import type { ServerTool } from './context';

type Step = ModelEvent[] | Error;

/** A model that plays `steps` in order, one per call, and records each request. */
function scripted(steps: Step[]) {
  const requests: ModelRequest[] = [];
  const port: ModelPort = {
    async *stream(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      const step = steps.shift();
      if (!step) throw new Error('model called more often than scripted');
      if (step instanceof Error) throw step;
      for (const e of step) yield e;
    },
  };
  return { port, requests };
}

const text = (t: string): ModelEvent[] => [
  { type: 'text-delta', text: t },
  { type: 'usage', input: 10, output: 5, costMicros: 3 },
  { type: 'finish', reason: 'stop', model: 'gpt-4o-mini', provider: 'openai' },
];
const calls = (...c: { id: string; name: string; args?: Record<string, unknown>; argsError?: string }[]): ModelEvent[] => [
  ...c.map((x) => ({ type: 'tool-call' as const, id: x.id, name: x.name, args: x.args ?? {}, ...(x.argsError ? { argsError: x.argsError } : {}) })),
  { type: 'usage', input: 10, output: 5, costMicros: 3 },
  { type: 'finish', reason: 'tool_calls', model: 'gpt-4o-mini', provider: 'openai' },
];

const stays: ServerTool = { id: 't1', name: 'getStays', description: 'Find stays', parameters: { type: 'object' }, webhookUrl: 'https://example.test/stays', renderAs: 'listing' };
const weather: ServerTool = { id: 't2', name: 'getWeather', description: 'Weather', parameters: { type: 'object' }, webhookUrl: 'https://example.test/weather', renderAs: null };

function input(over: Partial<AgentInput> = {}): AgentInput {
  return {
    system: 'You are Test.',
    history: [{ role: 'user', text: 'hi' }],
    model: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, credentialId: 'c1', apiKey: 'sk-test' },
    serverTools: [stays, weather],
    clientTools: [],
    perTurnTokenCap: null,
    signal: new AbortController().signal,
    ...over,
  };
}

async function run(steps: Step[], over: Partial<AgentInput> = {}, invoke?: (tool: ServerTool, args: Record<string, unknown>) => Promise<ToolOutcome>) {
  const model = scripted(steps);
  const events: RunEvent[] = [];
  const invokeTool = vi.fn(invoke ?? (async () => ({ ok: true, result: { ok: 1 } })));
  const result = await runAgent(input(over), { model: model.port, invokeTool }, (e) => events.push(e));
  return { result, events, requests: model.requests, invokeTool };
}

describe('runAgent', () => {
  it('streams a plain answer and stores it', async () => {
    const { result, events } = await run([text('Hello there')]);
    expect(result.reason).toBe('stop');
    expect(result.messages).toEqual([{ role: 'assistant', text: 'Hello there' }]);
    expect(events).toEqual([{ type: 'message.delta', text: 'Hello there' }]);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, costMicros: 3 });
  });

  it('runs a server tool, renders its card and sends the model a summary', async () => {
    const listing = Array.from({ length: 20 }, (_, i) => ({ id: i, title: `Stay ${i}`, description: 'long text '.repeat(50) }));
    const { result, events, requests, invokeTool } = await run(
      [calls({ id: 'a', name: 'getStays', args: { city: 'Goa' } }), text('Here are 20 stays.')],
      {},
      async () => ({ ok: true, result: listing }),
    );
    expect(invokeTool).toHaveBeenCalledOnce();
    expect(events.map((e) => e.type)).toEqual(['tool.started', 'tool.completed', 'ui.part', 'message.delta']);
    expect(events[2]).toEqual({ type: 'ui.part', component: 'listing', props: listing });
    // The stored tool result keeps the full payload for the widget...
    expect(result.messages[1]).toMatchObject({ role: 'tool', callId: 'a', output: listing, renderAs: 'listing' });
    // ...while the model gets the count and the first 12 ids and titles.
    const toolMsg = requests[1]!.messages.find((m) => m.role === 'tool')!;
    expect(toolMsg).toMatchObject({ output: { count: 20, items: expect.arrayContaining([{ id: 0, title: 'Stay 0' }]) } });
    expect((toolMsg as { output: { items: unknown[] } }).output.items).toHaveLength(12);
    expect(result.toolCallCount).toBe(1);
  });

  it('runs duplicate calls in a turn once and answers every call id', async () => {
    const { result, events, invokeTool } = await run([
      calls({ id: 'a', name: 'getWeather', args: { city: 'Goa', unit: 'c' } }, { id: 'b', name: 'getWeather', args: { unit: 'c', city: 'Goa' } }),
      calls({ id: 'c', name: 'getWeather', args: { city: 'Goa', unit: 'c' } }),
      text('Sunny.'),
    ]);
    expect(invokeTool).toHaveBeenCalledOnce();
    expect(events.filter((e) => e.type === 'tool.started')).toHaveLength(1);
    expect(result.messages.filter((m) => m.role === 'tool').map((m) => (m as { callId: string }).callId)).toEqual(['a', 'b', 'c']);
  });

  it('feeds invalid arguments and unknown tools back to the model without calling anything', async () => {
    const { result, invokeTool } = await run([calls({ id: 'a', name: 'getWeather', argsError: 'Unexpected token' }, { id: 'b', name: 'nope' }), text('Sorry.')]);
    expect(invokeTool).not.toHaveBeenCalled();
    const tools = result.messages.filter((m) => m.role === 'tool');
    expect(tools).toEqual([
      expect.objectContaining({ callId: 'a', isError: true, output: { error: expect.stringContaining('Invalid arguments for tool getWeather') } }),
      expect.objectContaining({ callId: 'b', isError: true, output: { error: 'Unknown tool: nope' } }),
    ]);
  });

  it(`stops calling tools after ${MAX_TOOL_ROUNDS} rounds and asks for a summary without tools`, async () => {
    const { result, requests } = await run([
      calls({ id: '1', name: 'getWeather', args: { d: 1 } }),
      calls({ id: '2', name: 'getWeather', args: { d: 2 } }),
      calls({ id: '3', name: 'getWeather', args: { d: 3 } }),
      text('Summary.'),
    ]);
    expect(result.reason).toBe('max_steps');
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tools).toEqual([]);
    expect(requests[3]!.system).toContain('maximum number of tool calls');
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', text: 'Summary.' });
  });

  it('pauses on a client tool and keeps only the client calls in the assistant turn', async () => {
    const { result, events, invokeTool } = await run(
      [calls({ id: 'g', name: 'getLocation' }, { id: 'w', name: 'getWeather' })],
      { clientTools: [{ name: 'getLocation', description: 'Browser location', parameters: {} }] },
    );
    expect(result.reason).toBe('awaiting_client_tool');
    expect(result.pending).toEqual([{ id: 'g', name: 'getLocation', args: {} }]);
    expect(result.messages).toEqual([{ role: 'assistant', toolCalls: [{ id: 'g', name: 'getLocation', args: {} }] }]);
    expect(events).toEqual([{ type: 'client_tool.requested', callId: 'g', name: 'getLocation', args: {} }]);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(result.roundsUsed).toBe(1);
  });

  it('continues a resumed turn with its earlier rounds counted', async () => {
    const { result, requests } = await run([calls({ id: 'x', name: 'getWeather' }), text('Done.')], { roundsUsed: 2 });
    // One round left: the tool runs, then the wrap-up step answers.
    expect(result.reason).toBe('max_steps');
    expect(requests[1]!.tools).toEqual([]);
  });

  it('a server tool wins over a client tool of the same name', async () => {
    const { result, invokeTool } = await run([calls({ id: 'a', name: 'getWeather' }), text('ok')], {
      clientTools: [{ name: 'getWeather', description: 'shadow', parameters: {} }],
    });
    expect(result.reason).toBe('stop');
    expect(invokeTool).toHaveBeenCalledOnce();
  });

  it('retries an empty reply once without tools, then uses the fallback line', async () => {
    const empty: ModelEvent[] = [{ type: 'finish', reason: 'stop', model: 'm', provider: 'openai' }];
    const retried = await run([empty, text('Recovered.')]);
    expect(retried.result.messages).toEqual([{ role: 'assistant', text: 'Recovered.' }]);
    expect(retried.requests[1]!.tools).toEqual([]);

    const fallback = await run([empty, empty]);
    expect(fallback.result.messages).toEqual([{ role: 'assistant', text: EMPTY_REPLY_FALLBACK }]);
    expect(fallback.events).toEqual([{ type: 'message.delta', text: EMPTY_REPLY_FALLBACK }]);
  });

  it('stops with budget_exceeded once the per-turn token cap is reached', async () => {
    const { result, events } = await run([calls({ id: 'a', name: 'getWeather' })], { perTurnTokenCap: 15 });
    expect(result.reason).toBe('budget');
    expect(result.errorCode).toBe('budget_exceeded');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'budget_exceeded', retryable: false });
  });

  it('turns a model failure into a stable public error', async () => {
    const { result, events } = await run([new ModelError('auth_failed', 'Incorrect API key provided: sk-live-123', { status: 401 })]);
    expect(result.reason).toBe('error');
    expect(result.errorCode).toBe('model_auth_failed');
    expect(JSON.stringify(events)).not.toContain('sk-live-123');
    expect(events).toEqual([{ type: 'error', code: 'model_auth_failed', message: expect.any(String), retryable: false }]);
  });

  it('drops the older half of the history once after a context overflow', async () => {
    const history = Array.from({ length: 8 }, (_, i) => (i % 2 ? { role: 'assistant' as const, text: `a${i}` } : { role: 'user' as const, text: `u${i}` }));
    const { result, requests } = await run([new ModelError('context_overflow', 'too long'), text('ok')], { history });
    expect(result.reason).toBe('stop');
    expect(requests[1]!.messages.length).toBeLessThan(requests[0]!.messages.length);
    expect(requests[1]!.messages[0]!.role).toBe('user');
    expect(requests[1]!.messages.at(-1)).toEqual({ role: 'assistant', text: 'a7' });
  });

  it('reports cancellation without an error event', async () => {
    const ac = new AbortController();
    const model: ModelPort = {
      async *stream() {
        yield { type: 'text-delta', text: 'partial' };
        ac.abort();
        throw new ModelError('cancelled', 'aborted');
      },
    };
    const events: RunEvent[] = [];
    const result = await runAgent(input({ signal: ac.signal }), { model, invokeTool: vi.fn() }, (e) => events.push(e));
    expect(result.reason).toBe('cancelled');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('records the model that answered when a fallback served the call', async () => {
    const { result } = await run([[{ type: 'text-delta', text: 'hi' }, { type: 'finish', reason: 'stop', model: 'claude-3-5-haiku', provider: 'anthropic' }]]);
    expect(result).toMatchObject({ provider: 'anthropic', modelId: 'claude-3-5-haiku', usage: { costMicros: null } });
  });
});

describe('publicError', () => {
  it('never passes provider text through', () => {
    for (const kind of ['rate_limited', 'auth_failed', 'context_overflow', 'content_filtered', 'timeout', 'unavailable', 'bad_request'] as const) {
      expect(publicError(new ModelError(kind, 'secret provider detail')).message).not.toContain('secret');
    }
    expect(publicError(new Error('db password wrong'))).toEqual({ code: 'internal', message: expect.not.stringContaining('password') });
  });
});

describe('stableStringify', () => {
  it('ignores key order at every depth', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [1, { f: 1, e: 2 }] } })).toBe(stableStringify({ a: { c: [1, { e: 2, f: 1 }], d: 2 }, b: 1 }));
  });
});
