import { describe, expect, it } from 'vitest';
import { canEmbed, createEmbedder } from './embeddings';
import type { ModelRef } from './types';

const DIM = 4;
const openai: ModelRef = { provider: 'openai', model: 'text-embedding-3-small', baseUrl: null, credentialId: 'c', apiKey: 'sk-test' };
const vector = (n: number, dim = DIM) => Array.from({ length: dim }, (_, i) => n + i / 10);

type Call = { url: string; body: any; headers: Headers };

/** Answers like the provider's HTTP API. `respond` may override a call by index. */
function server(respond: (call: Call, n: number) => Response | null = () => null) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) };
    calls.push(call);
    const override = respond(call, calls.length - 1);
    if (override) return override;
    if (call.body.requests) return Response.json({ embeddings: call.body.requests.map((_: unknown, i: number) => ({ values: vector(i) })) });
    if (call.body.content) return Response.json({ embedding: { values: vector(0) } });
    return Response.json({ object: 'list', data: call.body.input.map((_: string, i: number) => ({ object: 'embedding', index: i, embedding: vector(i) })), usage: { prompt_tokens: call.body.input.length, total_tokens: call.body.input.length } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
const error = (status: number, message: string, headers: Record<string, string> = {}) => Response.json({ error: { message, type: 'x', code: 'x', param: null } }, { status, headers });

describe('createEmbedder', () => {
  it('asks OpenAI for the fixed size and returns vectors in order', async () => {
    const s = server();
    const r = await createEmbedder({ fetch: s.fetch }).embed({ model: openai, texts: ['a', 'b'], purpose: 'document', dimensions: DIM });
    expect(r).toEqual({ vectors: [vector(0), vector(1)], tokens: 2 });
    expect(s.calls[0]!.url).toBe('https://api.openai.com/v1/embeddings');
    expect(s.calls[0]!.body).toMatchObject({ model: 'text-embedding-3-small', input: ['a', 'b'], dimensions: DIM });
  });

  it('tells Gemini whether the text is a passage or a question', async () => {
    const s = server();
    const embedder = createEmbedder({ fetch: s.fetch });
    const model: ModelRef = { ...openai, provider: 'gemini', model: 'gemini-embedding-001' };
    await embedder.embed({ model, texts: ['a', 'b'], purpose: 'document', dimensions: DIM });
    await embedder.embed({ model, texts: ['q'], purpose: 'query', dimensions: DIM });
    expect(JSON.stringify(s.calls[0]!.body)).toContain('RETRIEVAL_DOCUMENT');
    expect(JSON.stringify(s.calls[0]!.body)).toContain(`"outputDimensionality":${DIM}`);
    expect(JSON.stringify(s.calls[1]!.body)).toContain('RETRIEVAL_QUERY');
  });

  it('uses a compatible endpoint, and drops the size parameter when the server rejects it', async () => {
    const s = server((call) => (call.body.dimensions ? error(400, 'dimensions is not supported') : null));
    const embedder = createEmbedder({ fetch: s.fetch });
    const request = { model: { ...openai, baseUrl: 'http://ollama:11434/v1', model: 'local' }, texts: ['a'], purpose: 'document' as const, dimensions: DIM };
    expect((await embedder.embed(request)).vectors).toEqual([vector(0)]);
    expect(s.calls.map((c) => c.url)).toEqual(Array(2).fill('http://ollama:11434/v1/embeddings'));
    expect(s.calls[1]!.body.dimensions).toBeUndefined();
    // Remembered: the next question costs one call, not two.
    await embedder.embed(request);
    expect(s.calls).toHaveLength(3);
  });

  it('refuses a model with another vector size instead of storing it', async () => {
    const s = server(() => Response.json({ data: [{ index: 0, embedding: vector(0, 3) }], usage: { prompt_tokens: 1 } }));
    await expect(createEmbedder({ fetch: s.fetch }).embed({ model: openai, texts: ['a'], purpose: 'document', dimensions: DIM })).rejects.toThrow('returns 3 dimensions; aivoy needs 4');
    expect(s.calls).toHaveLength(1);
  });

  it('splits long lists into batches', async () => {
    const s = server();
    const r = await createEmbedder({ fetch: s.fetch }).embed({ model: openai, texts: Array.from({ length: 200 }, (_, i) => `t${i}`), purpose: 'document', dimensions: DIM });
    expect(s.calls.map((c) => c.body.input.length)).toEqual([96, 96, 8]);
    expect(r.vectors).toHaveLength(200);
    expect(r.tokens).toBe(200);
  });

  it('waits as long as a rate limit asks, then succeeds; a rejected key fails at once', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const limited = server((_c, n) => (n === 0 ? error(429, 'slow down', { 'retry-after': '2' }) : null));
    await createEmbedder({ fetch: limited.fetch, sleep }).embed({ model: openai, texts: ['a'], purpose: 'document', dimensions: DIM });
    expect(waits).toEqual([2000]);

    const denied = server(() => error(401, 'bad key'));
    await expect(createEmbedder({ fetch: denied.fetch, sleep }).embed({ model: openai, texts: ['a'], purpose: 'document', dimensions: DIM })).rejects.toMatchObject({ kind: 'auth_failed' });
    expect(denied.calls).toHaveLength(1);
  });

  it('refuses providers without an embeddings API', async () => {
    expect(canEmbed('anthropic')).toBe(false);
    await expect(createEmbedder({ fetch: server().fetch }).embed({ model: { ...openai, provider: 'anthropic' }, texts: ['a'], purpose: 'document', dimensions: DIM })).rejects.toThrow('anthropic has no embedding models');
  });
});
