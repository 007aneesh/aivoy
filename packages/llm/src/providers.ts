import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { createXai } from '@ai-sdk/xai';
import type { ModelRef } from './types';

/** Builds a language model for one call. Injected in tests to use a mock model. */
export type ModelFactory = (ref: ModelRef) => LanguageModelV4;

/**
 * Maps a credential to an AI SDK model. A base URL on an OpenAI or Grok
 * credential means an OpenAI-compatible server (Groq, vLLM, Ollama, a proxy),
 * served through the Chat Completions format as in v1.
 */
export const createModel: ModelFactory = (ref) => {
  const { apiKey, baseUrl, model } = ref;
  switch (ref.provider) {
    case 'openai':
      return baseUrl
        ? createOpenAICompatible({ name: 'openai-compatible', baseURL: baseUrl, apiKey, includeUsage: true }).chatModel(model)
        : createOpenAI({ apiKey }).chat(model);
    case 'grok':
      return baseUrl
        ? createOpenAICompatible({ name: 'grok-compatible', baseURL: baseUrl, apiKey, includeUsage: true }).chatModel(model)
        : createXai({ apiKey }).languageModel(model);
    case 'anthropic':
      return createAnthropic({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) }).messages(model);
    case 'gemini':
      return createGoogle({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) }).chat(model);
    default: {
      const unknown: never = ref.provider;
      throw new Error(`Unknown provider: ${String(unknown)}`);
    }
  }
};
