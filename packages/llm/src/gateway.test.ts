import { APICallError, type LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';
import { createServer } from 'node:net';
import { startTelemetry } from '@aivoy/observability/telemetry';
import { describe, expect, it, vi } from 'vitest';
import { classifyError, ModelError } from './errors';
import { announceModelMetrics, createGateway, type CallRecord } from './gateway';
import { costMicros, modelInfo } from './registry';
import type { ModelEvent, ModelRef, ModelRequest } from './types';

type Step = LanguageModelV4StreamPart[] | Error | 'hang';

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const finish = (unified: 'stop' | 'tool-calls' | 'length' = 'stop', u = usage(10, 5)): LanguageModelV4StreamPart => ({ type: 'finish', usage: u, finishReason: { unified, raw: unified } });
const text = (...chunks: string[]): LanguageModelV4StreamPart[] => [
  { type: 'text-start', id: 't' },
  ...chunks.map((delta) => ({ type: 'text-delta' as const, id: 't', delta })),
  { type: 'text-end', id: 't' },
];
const apiError = (statusCode: number, message = `HTTP ${statusCode}`, headers?: Record<string, string>) =>
  new APICallError({ message, url: 'https://provider.test', requestBodyValues: {}, statusCode, responseHeaders: headers, isRetryable: statusCode >= 500 || statusCode === 429 });

/** A factory whose models play `steps` in order, one step per model call. */
function scripted(steps: Step[]) {
  const calls: { ref: ModelRef; prompt: unknown; providerOptions: unknown }[] = [];
  const factory = (ref: ModelRef) =>
    new MockLanguageModelV4({
      provider: ref.provider,
      modelId: ref.model,
      doStream: async (options) => {
        calls.push({ ref, prompt: options.prompt, providerOptions: options.providerOptions });
        const step = steps.shift();
        if (!step) throw new Error('no scripted step left');
        if (step instanceof Error) throw step;
        if (step === 'hang') return { stream: new ReadableStream<LanguageModelV4StreamPart>({ start() {} }) };
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(c) {
              for (const p of step) c.enqueue(p);
              c.close();
            },
          }),
        };
      },
    });
  return { factory, calls };
}

const ref = (over: Partial<ModelRef> = {}): ModelRef => ({ provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, credentialId: 'cred-1', apiKey: 'sk-test', ...over });
const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({ model: ref(), system: 'Be brief.', messages: [{ role: 'user', text: 'hi' }], tools: [], ...over });

async function collect(it: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const fastOptions = { sleep: vi.fn(async () => {}), random: () => 0.5, timeouts: { firstEventMs: 200, idleMs: 200 } };

describe('gateway: normal streams', () => {
  it('maps text, usage with cost, and finish', async () => {
    const { factory } = scripted([[...text('Hel', 'lo'), finish('stop', usage(1_000_000, 1_000_000))]]);
    const events = await collect(createGateway({ factory, ...fastOptions }).stream(request()));
    expect(events).toEqual([
      { type: 'text-delta', text: 'Hel' },
      { type: 'text-delta', text: 'lo' },
      { type: 'usage', input: 1_000_000, output: 1_000_000, cachedInput: 0, costMicros: 750_000 },
      { type: 'finish', reason: 'stop', model: 'gpt-4o-mini', provider: 'openai' },
    ]);
  });

  it('returns tool calls without executing them and reports finish as tool_calls', async () => {
    const { factory } = scripted([[{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: '{"q":"goa"}' }, finish('tool-calls')]]);
    const events = await collect(
      createGateway({ factory, ...fastOptions }).stream(request({ tools: [{ name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] })),
    );
    expect(events[0]).toEqual({ type: 'tool-call', id: 'c1', name: 'search', args: { q: 'goa' } });
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'tool_calls' });
  });

  it('flags tool arguments that are not valid JSON', async () => {
    const { factory } = scripted([[{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: '{"q":' }, finish('tool-calls')]]);
    const events = await collect(createGateway({ factory, ...fastOptions }).stream(request({ tools: [{ name: 'search', description: '', parameters: { type: 'object' } }] })));
    expect(events[0]).toMatchObject({ type: 'tool-call', id: 'c1', name: 'search', args: {} });
    expect((events[0] as { argsError?: string }).argsError).toBeTruthy();
  });

  it('sends history, tool calls and tool results to the provider', async () => {
    const { factory, calls } = scripted([[...text('ok'), finish()]]);
    await collect(
      createGateway({ factory, ...fastOptions }).stream(
        request({
          messages: [
            { role: 'user', text: 'find stays' },
            { role: 'assistant', toolCalls: [{ id: 'c1', name: 'search', args: { q: 'goa' } }] },
            { role: 'tool', callId: 'c1', name: 'search', output: [{ id: 1 }], isError: false },
            { role: 'tool', callId: 'c1', name: 'search', output: 'line "one"\nline two', isError: false },
          ],
          tools: [{ name: 'search', description: '', parameters: { type: 'object' } }],
        }),
      ),
    );
    const prompt = calls[0]!.prompt as { role: string; content: unknown }[];
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(JSON.stringify(prompt[3])).toContain('"toolCallId":"c1"');
    // Text stays text; as JSON its quotes and line breaks would reach the model escaped.
    expect((prompt[3]!.content as { output: unknown }[])[1]!.output).toEqual({ type: 'text', value: 'line "one"\nline two' });
  });
});

describe('gateway: failures', () => {
  it('retries a rate limit before any output, honouring Retry-After', async () => {
    const sleep = vi.fn(async () => {});
    const { factory, calls } = scripted([apiError(429, 'slow down', { 'retry-after': '2' }), [...text('ok'), finish()]]);
    const events = await collect(createGateway({ factory, ...fastOptions, sleep }).stream(request()));
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
    expect(events[0]).toEqual({ type: 'text-delta', text: 'ok' });
  });

  it('does not retry authentication failures', async () => {
    const { factory, calls } = scripted([apiError(401)]);
    await expect(collect(createGateway({ factory, ...fastOptions }).stream(request()))).rejects.toMatchObject({ kind: 'auth_failed' });
    expect(calls).toHaveLength(1);
  });

  it('never retries once output has reached the caller', async () => {
    const { factory, calls } = scripted([[...text('partial'), { type: 'error', error: apiError(503) }]]);
    const seen: ModelEvent[] = [];
    await expect(
      (async () => {
        for await (const e of createGateway({ factory, ...fastOptions }).stream(request())) seen.push(e);
      })(),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    expect(seen).toEqual([{ type: 'text-delta', text: 'partial' }]);
    expect(calls).toHaveLength(1);
  });

  it('moves to the fallback model when the primary stays unavailable', async () => {
    const records: CallRecord[] = [];
    const { factory, calls } = scripted([apiError(503), apiError(503), apiError(503), apiError(503), [...text('from fallback'), finish()]]);
    const events = await collect(
      createGateway({ factory, ...fastOptions, onCall: (r) => records.push(r) }).stream(
        request({ fallbacks: [ref({ provider: 'anthropic', model: 'claude-sonnet-4-6', credentialId: 'cred-2' })] }),
      ),
    );
    expect(calls.map((c) => c.ref.credentialId)).toEqual(['cred-1', 'cred-1', 'cred-1', 'cred-1', 'cred-2']);
    expect(events.at(-1)).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-6' });
    expect(records.map((r) => r.outcome)).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable', 'ok']);
  });

  it('opens the circuit after repeated failures and skips the credential while open', async () => {
    let t = 0;
    const steps: Step[] = Array.from({ length: 3 }, () => apiError(503));
    const { factory, calls } = scripted(steps);
    const gateway = createGateway({ factory, ...fastOptions, now: () => t, breaker: { failureThreshold: 3, openMs: 1000 } });
    await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'unavailable' });
    expect(calls).toHaveLength(3);
    await expect(collect(gateway.stream(request()))).rejects.toThrow(/circuit open/);
    expect(calls).toHaveLength(3);
    t = 1500; // half-open: one trial call goes through and closes the circuit
    steps.push([...text('back'), finish()]);
    expect((await collect(gateway.stream(request())))[0]).toEqual({ type: 'text-delta', text: 'back' });
  });

  it('waits seconds, not milliseconds, between retries', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const { factory } = scripted([apiError(503), apiError(503), apiError(503), [...text('ok'), finish()]]);
    await collect(createGateway({ factory, ...fastOptions, sleep, random: () => 0 }).stream(request()));
    // The shortest waits jitter allows; the longest are twice as long.
    expect(waits).toEqual([500, 1000, 2000]);
  });

  it('stops retrying once a visitor has waited too long', async () => {
    let t = 0;
    const sleep = async () => void (t += 50_000);
    const { factory, calls } = scripted([apiError(503), apiError(503), apiError(503), apiError(503)]);
    await expect(collect(createGateway({ factory, ...fastOptions, now: () => t, sleep }).stream(request()))).rejects.toMatchObject({ kind: 'unavailable' });
    expect(calls).toHaveLength(2);
  });

  it('keeps serving other chats while some are rate limited', async () => {
    const { factory } = scripted([...Array.from({ length: 12 }, () => apiError(429)), [...text('ok'), finish()]]);
    const gateway = createGateway({ factory, ...fastOptions });
    for (let i = 0; i < 3; i++) await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'rate_limited' });
    expect((await collect(gateway.stream(request())))[0]).toEqual({ type: 'text-delta', text: 'ok' });
  });

  it.each([
    ['is cancelled', 'cancel'],
    ['is refused', 'refuse'],
    ['is abandoned after some output', 'abandon'],
  ])('recovers when the trial call after an outage %s', async (_name, how) => {
    let t = 0;
    const steps: Step[] = [apiError(503)];
    const { factory } = scripted(steps);
    const gateway = createGateway({ factory, ...fastOptions, timeouts: { firstEventMs: 5000, idleMs: 5000 }, now: () => t, retry: { attempts: 0, baseMs: 0, maxMs: 0 }, breaker: { failureThreshold: 1, openMs: 1000 } });
    await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'unavailable' });

    t = 1500;
    if (how === 'cancel') {
      steps.push('hang');
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 10);
      await expect(collect(gateway.stream(request({ signal: controller.signal })))).rejects.toMatchObject({ kind: 'cancelled' });
    } else if (how === 'refuse') {
      steps.push(apiError(400));
      await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'bad_request' });
    } else {
      steps.push([...text('one', 'two'), finish()]);
      for await (const _ of gateway.stream(request())) break;
    }

    steps.push([...text('back'), finish()]);
    expect((await collect(gateway.stream(request())))[0]).toEqual({ type: 'text-delta', text: 'back' });
  });

  it('times out when the model sends nothing', async () => {
    const { factory } = scripted(['hang', 'hang', 'hang', 'hang']);
    await expect(collect(createGateway({ factory, ...fastOptions, timeouts: { firstEventMs: 20, idleMs: 20 } }).stream(request()))).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('stops without retrying when the caller cancels', async () => {
    const controller = new AbortController();
    const { factory, calls } = scripted(['hang', 'hang']);
    const run = collect(createGateway({ factory, ...fastOptions, timeouts: { firstEventMs: 5000, idleMs: 5000 } }).stream(request({ signal: controller.signal })));
    setTimeout(() => controller.abort(), 10);
    await expect(run).rejects.toMatchObject({ kind: 'cancelled' });
    expect(calls).toHaveLength(1);
  });
});

describe('tool-call-leak plugin', () => {
  const tools = [{ name: 'search', description: '', parameters: { type: 'object' } }];
  const llama = ref({ model: 'llama-3.3-70b-versatile', baseUrl: 'https://api.groq.com/openai/v1' });

  it('drops a leaked tool call and repeats the step with a corrective instruction', async () => {
    const { factory, calls } = scripted([
      [...text('<function=search>{"q":"goa"}</function>'), finish()],
      [{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: '{"q":"goa"}' }, finish('tool-calls')],
    ]);
    const events = await collect(createGateway({ factory, ...fastOptions }).stream(request({ model: llama, tools })));
    expect(events.filter((e) => e.type === 'text-delta')).toEqual([]);
    expect(events.filter((e) => e.type === 'tool-call')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(2);
    expect(JSON.stringify(calls[1]!.prompt)).toContain('structured tool_calls field');
  });

  it('passes normal text through once it is clearly not a tool call', async () => {
    const long = 'Here are some lovely places to stay in Goa. '.repeat(4);
    const { factory, calls } = scripted([[...text(long), finish()]]);
    const events = await collect(createGateway({ factory, ...fastOptions }).stream(request({ model: llama, tools })));
    expect(events.filter((e) => e.type === 'text-delta').map((e) => (e as { text: string }).text).join('')).toBe(long);
    expect(calls).toHaveLength(1);
  });

  it('is off for models without the plugin', async () => {
    const { factory } = scripted([[...text('<function=search>'), finish()]]);
    const events = await collect(createGateway({ factory, ...fastOptions }).stream(request({ tools })));
    expect(events[0]).toEqual({ type: 'text-delta', text: '<function=search>' });
  });
});

describe('classifyError', () => {
  it('recognises context overflow, server errors and network failures', () => {
    expect(classifyError(apiError(400, "This model's maximum context length is 128000 tokens")).kind).toBe('context_overflow');
    expect(classifyError(apiError(400, 'bad param')).kind).toBe('bad_request');
    expect(classifyError(apiError(500)).kind).toBe('unavailable');
    expect(classifyError(new TypeError('fetch failed')).kind).toBe('unavailable');
    expect(new ModelError('timeout', 'x').transient).toBe(true);
    expect(new ModelError('auth_failed', 'x').transient).toBe(false);
  });
});

describe('thinking', () => {
  const sent = async (model: string) => {
    const { factory, calls } = scripted([[...text('ok'), finish()]]);
    await collect(createGateway({ factory, ...fastOptions }).stream(request({ model: ref({ provider: 'gemini', model }) })));
    return calls[0]!.providerOptions;
  };

  it.each(['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview'])('asks %s to think little, so the answer starts sooner', async (model) => {
    expect(await sent(model)).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } });
  });

  // They refuse the setting, or think more because their owner chose a model for that.
  it.each(['gemini-2.5-flash', 'gemini-1.5-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-image-preview'])('leaves %s alone', async (model) => {
    expect(await sent(model)).toBeUndefined();
  });
});

describe('registry', () => {
  it('prices known models, applies cached-input rates, and leaves unknown models unpriced', () => {
    expect(costMicros(modelInfo('openai', 'gpt-4o-mini'), { input: 1_000_000, output: 0, cachedInput: 1_000_000 })).toBe(75_000);
    expect(modelInfo('openai', 'my-finetune').price).toBeNull();
    expect(costMicros(modelInfo('openai', 'my-finetune'), { input: 10, output: 10 })).toBeNull();
    expect(modelInfo('openai', 'llama-3.3-70b-versatile').plugins).toEqual(['tool-call-leak']);
  });
});

describe('announceModelMetrics', () => {
  it('starts the series that a refused credential and an open breaker count on at zero', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });
    const telemetry = await startTelemetry({ serviceName: 'aivoy-test', logLevel: 'info', sampleRatio: 1, metricsPort: port });
    const alerting = async () => {
      const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
      const lines = text.split('\n').filter((l) => /^aivoy_llm_breaker_opened_total|^aivoy_llm_calls_total.*auth_failed/.test(l) && l.includes('openai'));
      return lines.map((l) => l.replace(/ \d{10,}$/, '')).sort();
    };
    try {
      announceModelMetrics();
      expect(await alerting()).toEqual(['aivoy_llm_breaker_opened_total{provider="openai"} 0', 'aivoy_llm_calls_total{provider="openai",outcome="auth_failed"} 0']);

      const { factory } = scripted([apiError(401), apiError(503)]);
      const gateway = createGateway({ ...fastOptions, factory, retry: { attempts: 0, baseMs: 0, maxMs: 0 }, breaker: { failureThreshold: 1, openMs: 1_000 } });
      await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'auth_failed' });
      await expect(collect(gateway.stream(request()))).rejects.toMatchObject({ kind: 'unavailable' });
      expect(await alerting()).toEqual(['aivoy_llm_breaker_opened_total{provider="openai"} 1', 'aivoy_llm_calls_total{provider="openai",outcome="auth_failed"} 1']);
    } finally {
      await telemetry.shutdown();
    }
  }, 30_000); // Loading the OpenTelemetry SDK is slow under a parallel `turbo run test`.
});
