import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { EmbeddingModelV4 } from '@ai-sdk/provider';
import { lazyMeter } from '@aivoy/observability/metrics';
import { classifyError, ModelError } from './errors';
import type { ModelRef, ProviderName } from './types';

/** Providers with an embeddings API. Anthropic and xAI credentials cannot be used for knowledge. */
export const EMBEDDING_PROVIDERS = ['openai', 'gemini'] as const satisfies readonly ProviderName[];

export const DEFAULT_EMBEDDING_MODEL: Record<(typeof EMBEDDING_PROVIDERS)[number], string> = {
  openai: 'text-embedding-3-small',
  gemini: 'gemini-embedding-001',
};

export function canEmbed(provider: ProviderName): provider is (typeof EMBEDDING_PROVIDERS)[number] {
  return (EMBEDDING_PROVIDERS as readonly string[]).includes(provider);
}

export interface EmbedRequest {
  /** `model` is the embedding model, not the credential's chat model. */
  model: ModelRef;
  texts: string[];
  /** Some models embed questions and passages differently. */
  purpose: 'document' | 'query';
  dimensions: number;
  signal?: AbortSignal;
}

export interface EmbedResult {
  /** One vector per text, in order, each with exactly `dimensions` numbers. */
  vectors: number[][];
  /** Null when the provider does not report usage. */
  tokens: number | null;
}

export interface EmbeddingPort {
  embed(req: EmbedRequest): Promise<EmbedResult>;
}

export interface EmbedderOptions {
  /** Injected by tests. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  retry?: { attempts: number; baseMs: number; maxMs: number };
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const calls = lazyMeter('aivoy.llm').createCounter('aivoy.llm.embedding_calls', { description: 'Embedding calls by outcome' });

/**
 * Reports a zero for refused credentials. A refusal is not retried, and an
 * alert on `increase()` misses a count whose first sample is already 1. Call
 * it once telemetry runs.
 */
export function announceEmbeddingMetrics(): void {
  for (const provider of EMBEDDING_PROVIDERS) calls.add(0, { provider, outcome: 'auth_failed' });
}

/** Texts per request. Gemini accepts at most 100. */
const BATCH = 96;

function embeddingModel(ref: ModelRef, fetch?: typeof globalThis.fetch): EmbeddingModelV4 {
  const { apiKey, baseUrl, model } = ref;
  switch (ref.provider) {
    case 'openai':
      return baseUrl
        ? createOpenAICompatible({ name: 'openai-compatible', baseURL: baseUrl, apiKey, fetch }).embeddingModel(model)
        : createOpenAI({ apiKey, fetch }).embeddingModel(model);
    case 'gemini':
      return createGoogle({ apiKey, fetch, ...(baseUrl ? { baseURL: baseUrl } : {}) }).embeddingModel(model);
    default:
      throw new ModelError('bad_request', `${ref.provider} has no embedding models`, { provider: ref.provider });
  }
}

/** Embeds texts in batches, retrying transient failures. Throws {@link ModelError}. */
export function createEmbedder(options: EmbedderOptions = {}): EmbeddingPort {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const retry = options.retry ?? { attempts: 3, baseMs: 500, maxMs: 10_000 };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;

  async function once(req: EmbedRequest, texts: string[], sendDimensions: boolean): Promise<EmbedResult> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const result = await embeddingModel(req.model, options.fetch).doEmbed({
      values: texts,
      abortSignal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
      ...(sendDimensions ? { dimensions: req.dimensions } : {}),
      ...(req.model.provider === 'gemini'
        ? { providerOptions: { google: { taskType: req.purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT' } } }
        : {}),
    });
    if (result.embeddings.length !== texts.length) {
      throw new ModelError('bad_request', `expected ${texts.length} embeddings, got ${result.embeddings.length}`, { provider: req.model.provider });
    }
    const wrong = result.embeddings.find((v) => v.length !== req.dimensions);
    if (wrong) {
      throw new ModelError('bad_request', `${req.model.model} returns ${wrong.length} dimensions; aivoy needs ${req.dimensions}`, { provider: req.model.provider });
    }
    return { vectors: result.embeddings, tokens: result.usage?.tokens ?? null };
  }

  /** Models that answered only without the `dimensions` parameter, so later calls skip the refused attempt. */
  const fixedSize = new Set<string>();

  async function batch(req: EmbedRequest, texts: string[]): Promise<EmbedResult> {
    const modelKey = `${req.model.provider}\n${req.model.baseUrl}\n${req.model.model}`;
    let sendDimensions = !fixedSize.has(modelKey);
    for (let n = 0; ; n++) {
      try {
        const result = await once(req, texts, sendDimensions);
        calls.add(1, { provider: req.model.provider, outcome: 'ok' });
        if (!sendDimensions) fixedSize.add(modelKey);
        return result;
      } catch (e) {
        const error = req.signal?.aborted ? new ModelError('cancelled', 'cancelled by caller', { provider: req.model.provider }) : classifyError(e, req.model.provider);
        // Models with one fixed size (ada-002, many self-hosted ones) reject the parameter. Their size is checked above.
        if (error.kind === 'bad_request' && error.status !== undefined && sendDimensions) {
          sendDimensions = false;
          continue;
        }
        calls.add(1, { provider: req.model.provider, outcome: error.kind });
        if (!error.transient || n >= retry.attempts) throw error;
        await sleep(Math.min(error.retryAfterMs ?? retry.baseMs * 2 ** n * (0.5 + random() / 2), retry.maxMs));
      }
    }
  }

  return {
    async embed(req) {
      const vectors: number[][] = [];
      let tokens: number | null = 0;
      for (let i = 0; i < req.texts.length; i += BATCH) {
        const part = await batch(req, req.texts.slice(i, i + BATCH));
        vectors.push(...part.vectors);
        tokens = tokens === null || part.tokens === null ? null : tokens + part.tokens;
      }
      return { vectors, tokens };
    },
  };
}
