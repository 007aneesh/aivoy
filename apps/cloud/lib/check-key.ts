import { PROVIDERS, type ProviderId } from './providers';

const TIMEOUT_MS = 5_000;

/**
 * Asks the provider whether it accepts a key, so a mistyped one is caught
 * while the person still has the right one at hand. Listing models costs
 * nothing. `unknown` covers everything but a clear no: an outage, or a key
 * that may chat but not list models, must not stop anyone from saving it.
 * Built-in addresses only, never one a customer typed.
 */
export async function checkKey(provider: ProviderId, apiKey: string, fetcher: typeof fetch = fetch): Promise<'ok' | 'refused' | 'unknown'> {
  const headers: Record<string, string> =
    provider === 'anthropic' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : provider === 'gemini' ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
  try {
    const res = await fetcher(`${PROVIDERS[provider].baseHint}/models`, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    void res.body?.cancel();
    if (res.ok) return 'ok';
    // Gemini and xAI answer 400 to a key they do not know. This request has nothing else that could be wrong.
    return res.status === 401 || (res.status === 400 && (provider === 'gemini' || provider === 'grok')) ? 'refused' : 'unknown';
  } catch {
    return 'unknown';
  }
}
