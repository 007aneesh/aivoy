import type { ProviderName } from './types';

export type ModelPlugin = 'tool-call-leak';

export interface ModelInfo {
  /** Matches model ids; the first matching entry wins. */
  match: RegExp;
  contextWindow: number;
  maxOutput: number;
  /** US dollars per million tokens. Null when unknown: cost is then not reported. */
  price: { input: number; output: number; cachedInput?: number } | null;
  tools: boolean;
  plugins: ModelPlugin[];
  /** Gemini 3 and later: how much the model thinks before it answers. Absent leaves the provider's default. */
  thinkingLevel?: 'low';
}

/**
 * Models the console offers, matched by id. Prices are list prices per
 * million tokens; override them for negotiated rates. Unlisted models fall
 * back to {@link DEFAULT_MODEL}: no price, no plugins.
 */
export const MODELS: ModelInfo[] = [
  { match: /^gpt-4o-mini/, contextWindow: 128_000, maxOutput: 16_384, price: { input: 0.15, output: 0.6, cachedInput: 0.075 }, tools: true, plugins: [] },
  { match: /^gpt-4o/, contextWindow: 128_000, maxOutput: 16_384, price: { input: 2.5, output: 10, cachedInput: 1.25 }, tools: true, plugins: [] },
  { match: /^gpt-4\.1-mini/, contextWindow: 1_047_576, maxOutput: 32_768, price: { input: 0.4, output: 1.6, cachedInput: 0.1 }, tools: true, plugins: [] },
  { match: /^gpt-4\.1/, contextWindow: 1_047_576, maxOutput: 32_768, price: { input: 2, output: 8, cachedInput: 0.5 }, tools: true, plugins: [] },
  { match: /^claude-.*haiku/, contextWindow: 200_000, maxOutput: 8_192, price: { input: 0.8, output: 4, cachedInput: 0.08 }, tools: true, plugins: [] },
  { match: /^claude-.*sonnet/, contextWindow: 200_000, maxOutput: 64_000, price: { input: 3, output: 15, cachedInput: 0.3 }, tools: true, plugins: [] },
  { match: /^claude-.*opus/, contextWindow: 200_000, maxOutput: 32_000, price: null, tools: true, plugins: [] },
  { match: /^gemini-1\.5-flash/, contextWindow: 1_048_576, maxOutput: 8_192, price: { input: 0.075, output: 0.3 }, tools: true, plugins: [] },
  // Support answers are short, and the visitor waits while the model thinks. Every Gemini 3 Flash text model accepts "low".
  { match: /^gemini-3(\.\d+)?-flash(-lite)?(-preview)?$/, contextWindow: 1_048_576, maxOutput: 8_192, price: null, tools: true, plugins: [], thinkingLevel: 'low' },
  { match: /^gemini-/, contextWindow: 1_048_576, maxOutput: 8_192, price: null, tools: true, plugins: [] },
  { match: /^grok-3-mini/, contextWindow: 131_072, maxOutput: 16_384, price: { input: 0.3, output: 0.5 }, tools: true, plugins: [] },
  { match: /^grok-/, contextWindow: 131_072, maxOutput: 16_384, price: null, tools: true, plugins: [] },
  // Open-weight families that sometimes write tool calls into the text channel.
  { match: /llama|mixtral|qwen|deepseek|gemma/i, contextWindow: 128_000, maxOutput: 8_192, price: null, tools: true, plugins: ['tool-call-leak'] },
];

export const DEFAULT_MODEL: Omit<ModelInfo, 'match'> = { contextWindow: 32_000, maxOutput: 4_096, price: null, tools: true, plugins: [] };

export function modelInfo(_provider: ProviderName, model: string, models: ModelInfo[] = MODELS): Omit<ModelInfo, 'match'> {
  return models.find((m) => m.match.test(model)) ?? DEFAULT_MODEL;
}

/** Cost in micro-dollars, or null when the model has no price. */
export function costMicros(info: Pick<ModelInfo, 'price'>, usage: { input: number; output: number; cachedInput?: number }): number | null {
  if (!info.price) return null;
  const cached = Math.min(usage.cachedInput ?? 0, usage.input);
  const fresh = usage.input - cached;
  const dollars =
    (fresh * info.price.input + cached * (info.price.cachedInput ?? info.price.input) + usage.output * info.price.output) / 1_000_000;
  return Math.round(dollars * 1_000_000);
}
