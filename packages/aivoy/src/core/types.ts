import type { ZodTypeAny, z } from 'zod';

/** A single piece of structured content the LLM can render in-thread. */
export interface Card<T = unknown> {
  type: string;
  data: T;
}

/** A source behind a statement in an answer. */
export interface Citation {
  /** Counts from 1 within the message. */
  number: number;
  title: string;
  headingPath: string[];
  /** The web page it comes from, or null. */
  url: string | null;
  /** Where in the text it stands. */
  offset: number;
}

export interface TextPart {
  kind: 'text';
  text: string;
  citations?: Citation[];
}

export interface CardPart {
  kind: 'card';
  card: Card;
}

export interface ErrorPart {
  kind: 'error';
  error: string;
}

export type MessagePart = TextPart | CardPart | ErrorPart;

export type Role = 'user' | 'assistant' | 'system';

export interface Message {
  id: string;
  role: Role;
  parts: MessagePart[];
  /** Set while streaming; flips false on done. */
  pending?: boolean;
  /** Tool calls the assistant produced for this turn. */
  toolCalls?: ToolCallRecord[];
  createdAt: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  args: unknown;
  result?: unknown;
  error?: string;
  status: 'running' | 'done' | 'error';
}

/** Tool definition. The single source of truth for both the LLM tool spec and runtime executor.
 *
 * Two shapes are supported:
 *  1. zod-schema flavour — `input` is a zod schema. The package converts it
 *     to JSON Schema for the LLM and uses zod for runtime arg validation.
 *  2. vanilla flavour — `parameters` is a pre-built JSON Schema object.
 *     Used by host pages that inject tools via `window.aivoyClientTools`
 *     without bringing in zod. Runtime validation is skipped.
 *
 * Exactly one of `input` / `parameters` must be set.
 */
export interface Tool<TInput extends ZodTypeAny = ZodTypeAny, TOutput = unknown> {
  name: string;
  description: string;
  input?: TInput;
  parameters?: Record<string, unknown>;
  run: (args: z.infer<TInput> | Record<string, unknown>, ctx: ToolRunContext) => Promise<TOutput> | TOutput;
  /** If set, a successful result is rendered as a card of this type instead of being summarized as text. */
  renderAs?: string;
}

export interface ToolRunContext {
  /** Static context passed to <Concierge context={...} />. Read-only. */
  context: Record<string, unknown>;
  /** Abort signal — fires if the user closes the panel mid-call or sends a new message. */
  signal: AbortSignal;
}

/** Helper for type-safe tool registration. */
export function defineTool<TInput extends ZodTypeAny, TOutput>(
  tool: Tool<TInput, TOutput>,
): Tool<TInput, TOutput> {
  return tool;
}

/**
 * Streaming chunks emitted by every adapter.
 *
 * `tool_call` is emitted by client-side adapters (openai/anthropic/gemini) so
 * the engine can run a registered tool locally. The cloud adapter never emits
 * `tool_call` — the cloud orchestrates tool execution server-side and instead
 * emits `tool_status` (informational; widget renders a chip) and `card`
 * (a structured message part the widget appends as a card).
 */
export type ChatChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown }
  | {
      type: 'tool_status';
      id: string;
      name: string;
      status: 'running' | 'done' | 'error';
      renderAs?: string | null;
    }
  | { type: 'card'; cardType: string; data: unknown }
  /** Cloud-emitted: the LLM called a tool the WIDGET registered locally
   *  (e.g. browser geolocation). The proxy adapter normalises this into
   *  a `tool_call` chunk so the engine's existing tool-execution path
   *  handles it transparently. */
  | { type: 'client_tool_call'; id: string; name: string; args: unknown }
  | { type: 'done' }
  | { type: 'error'; error: string };

export interface ChatRequest {
  /** Conversation history (excluding system message). */
  messages: Message[];
  /** System prompt — assistant identity + serialized context. */
  system: string;
  /** Available tool defs. Adapters convert to provider-specific shape. */
  tools: Tool[];
  /** Tool results to feed back after a tool_call (when continuing a turn). */
  toolResults?: { id: string; name: string; result: unknown; isError?: boolean }[];
  signal: AbortSignal;
}

export interface ChatAdapter {
  /** Streams a single round-trip with the LLM. The engine handles the multi-turn loop. */
  stream(req: ChatRequest): AsyncIterable<ChatChunk>;
}

export interface AssistantConfig {
  name: string;
  avatarUrl?: string;
  greeting?: string | ((ctx: Record<string, unknown>) => string);
  /** Quick-tap prompts shown in the empty state. */
  suggestedPrompts?: string[];
  /** Extra system-prompt text appended to the auto-generated one. */
  systemPrompt?: string;
}

export interface ThemeConfig {
  accent?: string;
  radius?: 'sm' | 'md' | 'lg' | 'xl';
  position?: 'bottom-right' | 'bottom-left';
  mode?: 'light' | 'dark' | 'auto';
}

export interface PersistenceConfig {
  strategy: 'none' | 'session' | 'local' | 'remote';
  key?: string;
  load?: () => Promise<Message[] | null> | Message[] | null;
  save?: (messages: Message[]) => Promise<void> | void;
}

export type ConciergeEvent =
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'message_sent'; text: string }
  | { type: 'message_received'; message: Message }
  | { type: 'tool_call'; name: string; args: unknown }
  | { type: 'tool_result'; name: string; result: unknown }
  | { type: 'tool_error'; name: string; error: string }
  | { type: 'error'; error: string };
