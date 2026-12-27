import { PROVIDERS, type ProviderId } from './providers';

const TIMEOUT_MS = 5_000;

/** Asks a provider for its model list. Built-in addresses only, never one a customer typed. */
export function fetchModels(provider: ProviderId, apiKey: string, fetcher: typeof fetch = fetch, query = ''): Promise<Response> {
  const headers: Record<string, string> =
    provider === 'anthropic' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : provider === 'gemini' ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
  return fetcher(`${PROVIDERS[provider].baseHint}/models${query}`, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/**
 * Asks the provider whether it accepts a key, so a mistyped one is caught
 * while the person still has the right one at hand. Listing models costs
 * nothing. `unknown` covers everything but a clear no: an outage, or a key
 * that may chat but not list models, must not stop anyone from saving it.
 */
export async function checkKey(provider: ProviderId, apiKey: string, fetcher: typeof fetch = fetch): Promise<'ok' | 'refused' | 'unknown'> {
  try {
    const res = await fetchModels(provider, apiKey, fetcher);
    void res.body?.cancel();
    if (res.ok) return 'ok';
    // Gemini and xAI answer 400 to a key they do not know. This request has nothing else that could be wrong.
    return res.status === 401 || (res.status === 400 && (provider === 'gemini' || provider === 'grok')) ? 'refused' : 'unknown';
  } catch {
    return 'unknown';
  }
}
