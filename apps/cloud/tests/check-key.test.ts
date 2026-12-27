import { describe, expect, it, vi } from 'vitest';
import { checkKey } from '@/lib/check-key';
import { PROVIDERS, type ProviderId } from '@/lib/providers';

const answering = (status: number) => vi.fn(async () => new Response('{}', { status })) as unknown as typeof fetch;

describe('checkKey', () => {
  it.each(Object.keys(PROVIDERS) as ProviderId[])('asks %s at its own address, with the key only in a header', async (provider) => {
    const fetcher = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    expect(await checkKey(provider, 'made-up-key', fetcher)).toBe('ok');
    const [url, init] = vi.mocked(fetcher).mock.calls[0]!;
    expect(url).toBe(`${PROVIDERS[provider].baseHint}/models`);
    expect(String(url)).not.toContain('made-up-key');
    expect(JSON.stringify(init!.headers)).toContain('made-up-key');
  });

  it.each([
    ['openai', 401, 'refused'],
    ['gemini', 400, 'refused'],
    ['grok', 400, 'refused'],
    // A restricted key may chat without being allowed to list models.
    ['openai', 403, 'unknown'],
    ['openai', 400, 'unknown'],
    ['anthropic', 529, 'unknown'],
    ['groq', 429, 'unknown'],
  ] as const)('%s answering %i means %s', async (provider, status, result) => {
    expect(await checkKey(provider, 'k', answering(status))).toBe(result);
  });

  it('does not block saving when the provider cannot be reached', async () => {
    expect(await checkKey('openai', 'k', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch)).toBe('unknown');
  });
});
