/**
 * Wire protocol v2 (docs/architecture/v2.md §15). The runtime, the console
 * and the widget share these schemas. Changing a shape here changes a public
 * contract: add fields, never repurpose them.
 */
import { z, type ZodTypeAny } from 'zod';

/**
 * A list of `min` to `max` items, for data from outside. Zod's own `.max()`
 * checks every item first and keeps an error for each, so a small request of
 * junk fills the memory (GHSA-mrhx-c7xc-m3w5). This one checks the length first.
 */
export function boundedArray<T extends ZodTypeAny>(item: T, { min = 0, max }: { min?: number; max: number }) {
  return z.array(z.unknown()).min(min).max(max).pipe(z.array(item));
}

// --- Errors -----------------------------------------------------------------

/** Stable error codes. Clients branch on these; provider and internal text never reaches them. */
export const ERROR_CODES = [
  'invalid_request',
  'invalid_session',
  'origin_not_allowed',
  'identity_invalid',
  'identity_mismatch',
  'not_found',
  'rate_limited',
  'budget_exceeded',
  'nothing_published',
  'assistant_misconfigured',
  'model_unavailable',
  'model_auth_failed',
  'context_overflow',
  'content_filtered',
  'run_not_resumable',
  'shutdown',
  'internal',
] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorBody = z.object({
  error: z.object({ code: ErrorCode, message: z.string(), retryable: z.boolean() }),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

/** Codes a client may retry without changing its request. */
export const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['rate_limited', 'model_unavailable', 'shutdown', 'internal']);

// --- Public config ----------------------------------------------------------

export const PublicConfig = z.object({
  assistant: z.object({
    name: z.string(),
    avatarUrl: z.string().nullable(),
    greeting: z.string().nullable(),
    suggestedPrompts: z.array(z.string()),
    theme: z.record(z.unknown()),
    enabledClientTools: z.array(z.string()),
  }),
  release: z.object({ environment: z.string(), version: z.number().int() }),
});
export type PublicConfig = z.infer<typeof PublicConfig>;

// --- Session ----------------------------------------------------------------

/** `POST /v2/session`. The publishable key goes in `Authorization: Bearer`. */
/** `POST /v2/session` and `POST /v2/session/refresh`. `user` is an identity JWT from the customer's backend. */
export const SessionRequest = z.object({ user: z.string().min(1).max(8192).optional() }).strict();
export type SessionRequest = z.infer<typeof SessionRequest>;

export const SessionResponse = z.object({
  token: z.string(),
  sessionId: z.string(),
  expiresAt: z.string().datetime(),
  config: PublicConfig,
  /** The identified end user (their id in the customer's system), or null for an anonymous session. */
  user: z.object({ id: z.string() }).nullable(),
});
export type SessionResponse = z.infer<typeof SessionResponse>;

// --- Conversations and messages ---------------------------------------------

export const ToolDisplay = z.object({ renderAs: z.string().nullable() });

/** A source behind a statement. `number` counts from 1 within a message, in the order sources are first cited. */
export const Citation = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  /** Headings above the passage, outermost first. */
  headingPath: z.array(z.string()),
  /** The web page it comes from, or null for files and texts. */
  url: z.string().nullable(),
});
export type Citation = z.infer<typeof Citation>;

export const MessagePart = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string(),
    /** `offset` is where in `text` the citation stands, in UTF-16 units. */
    citations: z.array(Citation.extend({ offset: z.number().int().nonnegative() })).optional(),
  }),
  z.object({ type: z.literal('tool'), callId: z.string(), name: z.string(), status: z.enum(['ok', 'error']), display: ToolDisplay }),
  z.object({ type: z.literal('ui'), component: z.string(), props: z.unknown() }),
]);
export type MessagePart = z.infer<typeof MessagePart>;

export const Message = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  parts: z.array(MessagePart),
  createdAt: z.string().datetime(),
});
export type Message = z.infer<typeof Message>;

export const ConversationResponse = z.object({
  id: z.string(),
  createdAt: z.string().datetime(),
  messages: z.array(Message),
  /** A run that is still going, so a restored widget can resume its stream. */
  activeRunId: z.string().nullable(),
});
export type ConversationResponse = z.infer<typeof ConversationResponse>;

/** `GET /v2/conversations`: the end user's conversations across sessions, or the session's own. Newest first. */
export const ConversationListResponse = z.object({
  conversations: z.array(z.object({ id: z.string(), createdAt: z.string().datetime(), lastMessageAt: z.string().datetime() })),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponse>;

/** A browser tool the widget can run, offered to the model for this message. */
export const ClientToolDef = z.object({
  name: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  description: z.string().max(1024).default(''),
  parameters: z.record(z.unknown()).default({}),
});
export type ClientToolDef = z.infer<typeof ClientToolDef>;

/** `POST /v2/conversations/:id/messages`. Responds with an SSE stream. */
export const SendMessageRequest = z.object({
  text: z.string().min(1).max(8000),
  clientTools: boundedArray(ClientToolDef, { max: 32 }).default([]),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

/** `POST /v2/runs/:id/client-tool-results`. Responds with the rest of the run as SSE. */
export const ClientToolResultsRequest = z.object({
  results: boundedArray(z.object({ callId: z.string().min(1), output: z.unknown(), isError: z.boolean().default(false) }), { min: 1, max: 32 }),
});
export type ClientToolResultsRequest = z.infer<typeof ClientToolResultsRequest>;

// --- Run events (SSE) -------------------------------------------------------

export const Usage = z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() });
export type Usage = z.infer<typeof Usage>;

/** Why a run stopped. `awaiting_client_tool` is a pause: the run resumes on client tool results. */
export const RunStopReason = z.enum(['stop', 'length', 'max_steps', 'budget', 'awaiting_client_tool', 'cancelled', 'error']);
export type RunStopReason = z.infer<typeof RunStopReason>;

export const RunEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run.started'), runId: z.string(), conversationId: z.string().nullable() }),
  z.object({ type: z.literal('message.delta'), text: z.string() }),
  /** Belongs at the end of the text streamed so far. */
  Citation.extend({ type: z.literal('citation') }),
  z.object({ type: z.literal('tool.started'), callId: z.string(), name: z.string(), display: ToolDisplay }),
  z.object({ type: z.literal('tool.completed'), callId: z.string(), name: z.string(), status: z.enum(['ok', 'error']), display: ToolDisplay }),
  z.object({ type: z.literal('ui.part'), component: z.string(), props: z.unknown() }),
  z.object({ type: z.literal('client_tool.requested'), callId: z.string(), name: z.string(), args: z.record(z.unknown()) }),
  z.object({ type: z.literal('run.completed'), reason: RunStopReason, usage: Usage }),
  z.object({ type: z.literal('error'), code: ErrorCode, message: z.string(), retryable: z.boolean() }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent['type'];

/** True for the event that ends a stream: nothing follows it for this run until it resumes. */
export function isTerminal(e: RunEvent): boolean {
  return e.type === 'run.completed';
}

/** Formats one SSE frame. `id` is the run step sequence a client sends back as `Last-Event-ID`. */
export function sseFrame(id: number, event: RunEvent): string {
  return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Parses SSE frames from a text buffer. Returns parsed events and the
 * unconsumed remainder. Strict by default: an unknown event throws. With
 * `lenient`, clients skip frames they do not understand (and count them in
 * `skipped`), so an older widget keeps working when the server adds an event.
 */
export function parseSse(buffer: string, opts: { lenient?: boolean } = {}): { events: { id: number | null; event: RunEvent }[]; rest: string; skipped: number } {
  const events: { id: number | null; event: RunEvent }[] = [];
  let skipped = 0;
  const frames = buffer.split('\n\n');
  const rest = frames.pop() ?? '';
  for (const frame of frames) {
    let id: number | null = null;
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('id:')) id = Number(line.slice(3).trim());
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue; // comments and keep-alives
    if (!opts.lenient) {
      events.push({ id, event: RunEvent.parse(JSON.parse(data.join('\n'))) });
      continue;
    }
    let parsed: ReturnType<typeof RunEvent.safeParse>;
    try {
      parsed = RunEvent.safeParse(JSON.parse(data.join('\n')));
    } catch {
      skipped++;
      continue;
    }
    if (parsed.success) events.push({ id, event: parsed.data });
    else skipped++;
  }
  return { events, rest, skipped };
}
