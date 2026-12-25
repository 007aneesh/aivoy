/**
 * The gateway's own vocabulary. Nothing outside `packages/llm` imports the AI
 * SDK: the runtime depends on these types, so a provider can get a direct
 * adapter later without touching the agent (ADR 0003).
 */

export const PROVIDER_NAMES = ['openai', 'anthropic', 'gemini', 'grok'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** One model to call, with the decrypted key for this call only. */
export interface ModelRef {
  provider: ProviderName;
  model: string;
  /** OpenAI-compatible endpoint (Groq, vLLM, Ollama) or a provider proxy. */
  baseUrl: string | null;
  /** Identifies the credential for circuit breaking and metrics. Never the key. */
  credentialId: string;
  apiKey: string;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ModelMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text?: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; output: unknown; isError: boolean };

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ModelRequest {
  model: ModelRef;
  /** Tried in order when `model` is unavailable or rate limited before any output. */
  fallbacks?: ModelRef[];
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export type ModelEvent =
  | { type: 'text-delta'; text: string }
  /** `argsError` is set when the model produced arguments that are not valid JSON. */
  | { type: 'tool-call'; id: string; name: string; args: Record<string, unknown>; argsError?: string }
  | { type: 'usage'; input: number; output: number; cachedInput?: number; costMicros: number | null }
  | { type: 'finish'; reason: FinishReason; model: string; provider: ProviderName };

/** Streams one model step. Throws {@link ModelError} for failures the caller can act on. */
export interface ModelPort {
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}
