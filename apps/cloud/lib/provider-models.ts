import { z } from 'zod';
import { fetchModels } from './check-key';
import type { ProviderId } from './providers';

const OpenAiList = z.object({ data: z.array(z.object({ id: z.string() })) });
const GeminiList = z.object({ models: z.array(z.object({ name: z.string(), supportedGenerationMethods: z.array(z.string()).default([]) })) });

/** Models that list themselves next to the chat ones but do something else. */
const NOT_CHAT = /image|imagine|audio|speech|tts|whisper|transcribe|realtime|live|video|embed|moderation|guard|orpheus|robotics|computer-use|deep-research/;
/** OpenAI does not say what a model is for. Its pro and codex models do not answer on the chat endpoint we use. */
const OPENAI_CHAT = /^(gpt-|chatgpt-|o\d)/;
const OPENAI_NOT_CHAT = /-pro\b|codex|instruct|search/;

function chatModels(provider: ProviderId, body: unknown): string[] {
  const ids =
    provider === 'gemini'
      ? GeminiList.parse(body)
          .models.filter((m) => m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => m.name.replace(/^models\//, ''))
          .filter((id) => id.startsWith('gemini-'))
      : OpenAiList.parse(body).data.map((m) => m.id);
  const chat = ids.filter((id) => !NOT_CHAT.test(id) && (provider !== 'openai' || (OPENAI_CHAT.test(id) && !OPENAI_NOT_CHAT.test(id))));
  const all = new Set(chat);
  // "gpt-4o-2024-08-06" next to "gpt-4o" is noise.
  return [...all].filter((id) => !all.has(id.replace(/-\d{4}-\d{2}-\d{2}$/, '')) || !/-\d{4}-\d{2}-\d{2}$/.test(id)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

/** The provider's chat models, or null when it gives no usable list. Then people type a name. */
export async function listChatModels(provider: ProviderId, apiKey: string, fetcher: typeof fetch = fetch): Promise<string[] | null> {
  // Both answer in pages, and one page of this size holds every model.
  const query = provider === 'gemini' ? '?pageSize=1000' : provider === 'anthropic' ? '?limit=1000' : '';
  try {
    const res = await fetchModels(provider, apiKey, fetcher, query);
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const models = chatModels(provider, await res.json());
    return models.length ? models : null;
  } catch {
    return null;
  }
}
