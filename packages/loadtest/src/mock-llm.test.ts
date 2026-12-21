import type { AddressInfo } from 'node:net';
import { createGateway, createModel, type ModelEvent } from '@aivoy/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockLlm, modelTimeMs, optionsFromEnv } from './mock-llm';

describe('mock LLM', () => {
  const opts = { ttftMs: 30, chunks: 5, chunkMs: 5 };
  const server = createMockLlm(opts);
  let baseUrl = '';
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  it('streams an answer the runtime model gateway parses, with usage', async () => {
    const gateway = createGateway({ factory: createModel });
    const started = Date.now();
    const events: ModelEvent[] = [];
    for await (const e of gateway.stream({
      model: { provider: 'openai', model: 'mock', baseUrl: `${baseUrl}/v1`, credentialId: 'load', apiKey: 'sk-load' },
      system: 'test',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
    }))
      events.push(e);
    const text = events.flatMap((e) => (e.type === 'text-delta' ? [e.text] : [])).join('');
    expect(text).toBe('word0 word1 word2 word3 word4 ');
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', input: 50, output: 5 }));
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'stop' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(modelTimeMs(opts) - 5);
    expect(await (await fetch(`${baseUrl}/stats`)).json()).toEqual({ served: 1 });
  });

  it('reads its settings from the environment', () => {
    expect(optionsFromEnv({})).toEqual({ port: 4010, ttftMs: 200, chunks: 20, chunkMs: 10 });
    expect(optionsFromEnv({ MOCK_LLM_TTFT_MS: '0', MOCK_LLM_CHUNKS: '3' })).toMatchObject({ ttftMs: 0, chunks: 3 });
    expect(modelTimeMs({ ttftMs: 200, chunks: 20, chunkMs: 10 })).toBe(390);
  });
});
