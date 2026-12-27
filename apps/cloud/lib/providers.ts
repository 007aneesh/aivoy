/** The model providers the console offers. Groq is stored as an OpenAI-compatible endpoint. */
export const PROVIDERS = {
  openai: { name: 'OpenAI', model: 'gpt-4o-mini', baseHint: 'https://api.openai.com/v1', keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys', note: 'Paid' },
  anthropic: { name: 'Anthropic', model: 'claude-sonnet-4-6', baseHint: 'https://api.anthropic.com/v1', keyHint: 'sk-ant-…', keyUrl: 'https://console.anthropic.com/settings/keys', note: 'Paid' },
  gemini: { name: 'Gemini', model: 'gemini-3.6-flash', baseHint: 'https://generativelanguage.googleapis.com/v1beta', keyHint: 'Paste your key', keyUrl: 'https://aistudio.google.com/apikey', note: 'Has a free plan' },
  groq: { name: 'Groq', model: 'llama-3.3-70b-versatile', baseHint: 'https://api.groq.com/openai/v1', keyHint: 'gsk_…', keyUrl: 'https://console.groq.com/keys', note: 'Has a free plan' },
  grok: { name: 'Grok (xAI)', model: 'grok-3-mini', baseHint: 'https://api.x.ai/v1', keyHint: 'xai-…', keyUrl: 'https://console.x.ai', note: 'Paid' },
} as const;
export type ProviderId = keyof typeof PROVIDERS;

/** Which of them a saved account belongs to. Null for an address a customer typed. */
export function providerOf({ provider, baseUrl }: { provider: string; baseUrl: string | null }): ProviderId | null {
  if (baseUrl) return (Object.keys(PROVIDERS) as ProviderId[]).find((id) => PROVIDERS[id].baseHint === baseUrl) ?? null;
  return provider in PROVIDERS ? (provider as ProviderId) : null;
}
