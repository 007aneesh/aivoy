import { describe, expect, it, vi } from 'vitest';
import { listChatModels } from '@/lib/provider-models';
import { providerOf, PROVIDERS, type ProviderId } from '@/lib/providers';

const answering = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const data = (...ids: string[]) => ({ data: ids.map((id) => ({ id })) });
const list = (provider: ProviderId, body: unknown) => listChatModels(provider, 'made-up-key', answering(body));

describe('listChatModels', () => {
  it.each(Object.keys(PROVIDERS) as ProviderId[])('asks %s at its own address, with the key only in a header', async (provider) => {
    const fetcher = answering({});
    await listChatModels(provider, 'made-up-key', fetcher);
    const [url, init] = vi.mocked(fetcher).mock.calls[0]!;
    expect(String(url).startsWith(`${PROVIDERS[provider].baseHint}/models`)).toBe(true);
    expect(String(url)).not.toContain('made-up-key');
    expect(JSON.stringify(init!.headers)).toContain('made-up-key');
    expect(init!.redirect).toBe('error');
  });

  it('offers only Gemini models that chat, newest first', async () => {
    const m = (name: string, ...supportedGenerationMethods: string[]) => ({ name: `models/${name}`, supportedGenerationMethods });
    const models = [
      m('gemini-2.5-flash', 'generateContent'),
      m('gemini-3.6-flash', 'generateContent', 'countTokens'),
      m('gemini-3.6-flash-image', 'generateContent'),
      m('gemini-2.5-flash-preview-tts', 'generateContent'),
      m('gemini-3-flash-live', 'bidiGenerateContent'),
      m('gemini-embedding-001', 'embedContent'),
      m('imagen-4.0-generate-001', 'predict'),
    ];
    expect(await list('gemini', { models })).toEqual(['gemini-3.6-flash', 'gemini-2.5-flash']);
  });

  it('leaves out OpenAI models that do not chat, and dated copies of one already listed', async () => {
    const ids = ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18', 'gpt-4o-2024-05-13', 'o3', 'o1-pro', 'gpt-5-codex', 'gpt-4o-realtime-preview', 'gpt-4o-transcribe', 'gpt-image-1', 'gpt-3.5-turbo-instruct', 'text-embedding-3-small', 'whisper-1', 'dall-e-3', 'omni-moderation-latest'];
    expect(await list('openai', data(...ids))).toEqual(['o3', 'gpt-4o-mini', 'gpt-4o-2024-05-13']);
  });

  it.each([
    ['groq', ['llama-3.3-70b-versatile', 'whisper-large-v3', 'meta-llama/llama-guard-4-12b'], ['llama-3.3-70b-versatile']],
    ['grok', ['grok-3-mini', 'grok-2-image-1212'], ['grok-3-mini']],
    ['anthropic', ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'], ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001']],
  ] as const)('reads the list of %s', async (provider, ids, expected) => {
    expect(await list(provider, data(...ids))).toEqual(expected);
  });

  it('answers null, so people can type a name, when there is no usable list', async () => {
    expect(await listChatModels('openai', 'k', answering(data('gpt-4o'), 403))).toBeNull();
    expect(await list('openai', { data: 'nonsense' })).toBeNull();
    expect(await list('openai', data('whisper-1'))).toBeNull();
    expect(await listChatModels('openai', 'k', vi.fn(async () => new Response('<html>')) as unknown as typeof fetch)).toBeNull();
    expect(await listChatModels('openai', 'k', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch)).toBeNull();
  });
});

describe('providerOf', () => {
  it('knows the built-in addresses', () => {
    expect(providerOf({ provider: 'gemini', baseUrl: null })).toBe('gemini');
    expect(providerOf({ provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1' })).toBe('groq');
    expect(providerOf({ provider: 'grok', baseUrl: 'https://api.x.ai/v1' })).toBe('grok');
  });

  it('never matches an address a customer typed, so their key is not sent anywhere', () => {
    expect(providerOf({ provider: 'openai', baseUrl: 'https://llm.internal/v1' })).toBeNull();
    expect(providerOf({ provider: 'openai', baseUrl: 'https://api.groq.com.evil.example/openai/v1' })).toBeNull();
  });
});
