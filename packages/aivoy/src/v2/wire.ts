/**
 * The v2 wire types the widget uses, as plain TypeScript.
 *
 * `@aivoy/protocol` is private: its code is bundled into the widget, but the
 * published `.d.ts` cannot import it. These mirror its zod-inferred types,
 * and `wire.test-d.ts` fails to compile if the two ever drift apart.
 */

export type ErrorCode = string;

export interface ErrorBody {
  error: { code: ErrorCode; message: string; retryable: boolean };
}

export interface PublicConfig {
  assistant: {
    name: string;
    avatarUrl: string | null;
    greeting: string | null;
    suggestedPrompts: string[];
    theme: Record<string, unknown>;
    enabledClientTools: string[];
  };
  release: { environment: string; version: number };
}

export interface SessionResponse {
  token: string;
  sessionId: string;
  expiresAt: string;
  config: PublicConfig;
  user: { id: string } | null;
}

export interface ToolDisplay {
  renderAs: string | null;
}

export interface Citation {
  number: number;
  title: string;
  headingPath: string[];
  url: string | null;
}

export type MessagePart =
  | { type: 'text'; text: string; citations?: (Citation & { offset: number })[] }
  | { type: 'tool'; callId: string; name: string; status: 'ok' | 'error'; display: ToolDisplay }
  | { type: 'ui'; component: string; props?: unknown };

export interface WireMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: MessagePart[];
  createdAt: string;
}

export interface ConversationResponse {
  id: string;
  createdAt: string;
  messages: WireMessage[];
  activeRunId: string | null;
}

export interface ConversationListResponse {
  conversations: { id: string; createdAt: string; lastMessageAt: string }[];
}

export interface ClientToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type RunStopReason = 'stop' | 'length' | 'max_steps' | 'budget' | 'awaiting_client_tool' | 'cancelled' | 'error';

export type RunEvent =
  | { type: 'run.started'; runId: string; conversationId: string | null }
  | { type: 'message.delta'; text: string }
  | ({ type: 'citation' } & Citation)
  | { type: 'tool.started'; callId: string; name: string; display: ToolDisplay }
  | { type: 'tool.completed'; callId: string; name: string; status: 'ok' | 'error'; display: ToolDisplay }
  | { type: 'ui.part'; component: string; props?: unknown }
  | { type: 'client_tool.requested'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'run.completed'; reason: RunStopReason; usage: Usage }
  | { type: 'error'; code: ErrorCode; message: string; retryable: boolean };
