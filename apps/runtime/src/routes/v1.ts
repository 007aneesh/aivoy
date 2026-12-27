import { boundedArray, type RunEvent } from '@aivoy/protocol';
import { followRun, parseBearer, publicConfig, RuntimeError, type ContextLoader, type LimitPolicy, type RunManager, type StoredMessage } from '@aivoy/runtime-core';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z, ZodError } from 'zod';
import { corsHeaders, type StreamDeps } from '../http';

export interface V1Deps extends StreamDeps {
  loader: ContextLoader;
  limits: LimitPolicy;
  manager: RunManager;
  ip(c: Context): string | null;
}

// Request shapes of the v1 widget. Existing embeds keep sending them.
/** v1 had no limit on tools. This is as many as OpenAI accepts in one request. */
const MAX_TOOLS = 128;
/** How many of a bad request's errors the answer names. */
const MAX_ISSUES = 5;
const ToolCallSchema = z.object({ id: z.string().min(1), name: z.string().min(1), args: z.record(z.unknown()) });
const WireMessageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string() }),
  z.object({ role: z.literal('assistant'), content: z.string().optional(), toolCalls: boundedArray(ToolCallSchema, { max: MAX_TOOLS }).optional() }),
  z.object({ role: z.literal('tool'), toolCallId: z.string().min(1), name: z.string().min(1), result: z.unknown(), isError: z.boolean().optional() }),
]);
const ClientToolSchema = z.object({ name: z.string().min(1), description: z.string().default(''), parameters: z.record(z.unknown()).default({}) });
export const V1ChatBody = z.object({ messages: boundedArray(WireMessageSchema, { min: 1, max: 200 }), clientTools: boundedArray(ClientToolSchema, { max: MAX_TOOLS }).optional() });
export type V1WireMessage = z.infer<typeof WireMessageSchema>;

/** NDJSON chunks the v1 widget reads. */
export type V1Chunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_status'; id: string; name: string; status: 'running' | 'done' | 'error'; renderAs?: string | null }
  | { type: 'card'; cardType: string; data: unknown }
  | { type: 'client_tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'done' }
  | { type: 'error'; error: string };

export function fromWire(messages: V1WireMessage[]): StoredMessage[] {
  return messages.map((m): StoredMessage => {
    if (m.role === 'user') return { role: 'user', text: m.content };
    if (m.role === 'tool') return { role: 'tool', callId: m.toolCallId, name: m.name, output: m.result, isError: m.isError ?? false };
    return { role: 'assistant', ...(m.content ? { text: m.content } : {}), ...(m.toolCalls?.length ? { toolCalls: m.toolCalls } : {}) };
  });
}

/** Maps a v2 run event to the v1 chunk it replaces. `run.started` has no v1 equivalent. */
export function toV1Chunk(event: RunEvent): V1Chunk | null {
  switch (event.type) {
    case 'message.delta':
      return { type: 'text', delta: event.text };
    case 'tool.started':
      return { type: 'tool_status', id: event.callId, name: event.name, status: 'running', renderAs: event.display.renderAs };
    case 'tool.completed':
      return { type: 'tool_status', id: event.callId, name: event.name, status: event.status === 'ok' ? 'done' : 'error', renderAs: event.display.renderAs };
    case 'ui.part':
      return { type: 'card', cardType: event.component, data: event.props };
    case 'client_tool.requested':
      return { type: 'client_tool_call', id: event.callId, name: event.name, args: event.args };
    case 'error':
      return { type: 'error', error: event.message };
    case 'run.completed':
      return { type: 'done' };
    default:
      return null;
  }
}

/**
 * v1 compatibility (m3-plan.md, "v1 compatibility"): the same URLs, request
 * bodies, NDJSON chunks and `{ error }` bodies as the v1 console routes, now
 * served by the runtime. Each request is one v2 run over the history the
 * widget sends. Closing the connection cancels the run, as it did in v1.
 */
export function v1Routes(deps: V1Deps) {
  const app = new Hono();
  const v1Error = (c: Context, status: number, message: string, headers: Record<string, string> = {}) =>
    Response.json({ error: message }, { status, headers: { ...corsHeaders(c.req.header('origin'), 'GET, POST, OPTIONS'), ...headers } });
  const v1Fail = (c: Context, error: unknown) => {
    if (error instanceof RuntimeError) return v1Error(c, error.status, error.message);
    deps.logger.error('v1.unhandled', { error });
    return v1Error(c, 500, 'Internal error');
  };

  app.use('/chat', bodyLimit({ maxSize: 1024 * 1024, onError: (c) => v1Error(c, 413, 'Request body too large') }));
  app.options('*', (c) => new Response(null, { status: 204, headers: corsHeaders(c.req.header('origin'), 'GET, POST, OPTIONS') }));

  app.get('/config', async (c) => {
    try {
      const key = await deps.loader.byToken(parseBearer(c.req.header('authorization')), c.req.header('origin') ?? null);
      // The credential is not decrypted: this route never calls a model.
      const ctx = await deps.loader.chatContext(key, { decrypt: false });
      return c.json(publicConfig(ctx), 200, { ...corsHeaders(c.req.header('origin'), 'GET, OPTIONS'), 'Cache-Control': 'no-cache' });
    } catch (error) {
      return v1Fail(c, error);
    }
  });

  app.post('/chat', async (c) => {
    const origin = c.req.header('origin') ?? null;
    let body: z.infer<typeof V1ChatBody>;
    try {
      body = V1ChatBody.parse(await c.req.json());
    } catch (error) {
      const shown = error instanceof ZodError ? new ZodError(error.issues.slice(0, MAX_ISSUES)) : error;
      return v1Error(c, 400, shown instanceof Error ? shown.message : 'Invalid request body');
    }

    let ctx;
    let limitHeaders: Record<string, string>;
    try {
      const key = await deps.loader.byToken(parseBearer(c.req.header('authorization')), origin);
      ctx = await deps.loader.chatContext(key);
      const limits = await deps.limits.checkMessage(key, { ip: deps.ip(c), sessionId: null });
      limitHeaders = limits.headers;
      if (limits.error) return v1Error(c, 429, limits.error.message, { ...limitHeaders, 'Retry-After': String(limits.error.retryAfterSec) });
    } catch (error) {
      return v1Fail(c, error);
    }

    let runId: string;
    try {
      ({ runId } = await deps.manager.startInline(ctx, fromWire(body.messages), body.clientTools ?? []));
    } catch (error) {
      return v1Fail(c, error);
    }

    const requestId = c.req.header('x-aivoy-request-id') ?? runId;
    const encoder = new TextEncoder();
    const stop = new AbortController();
    const signal = c.req.raw.signal;
    const disconnect = () => {
      stop.abort();
      // v1 semantics: the widget closing the stream stops the answer.
      void deps.manager.cancel(runId).catch((error) => deps.logger.warn('v1.cancel_failed', { runId, error }));
    };
    signal.addEventListener('abort', disconnect, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (chunk: V1Chunk) => {
          if (stop.signal.aborted) return;
          try {
            controller.enqueue(encoder.encode(JSON.stringify(chunk) + '\n'));
          } catch {
            stop.abort();
          }
        };
        try {
          for await (const { event } of followRun(deps.store, deps.bus, runId, 0, { signal: stop.signal })) {
            const chunk = toV1Chunk(event);
            if (chunk) write(chunk);
          }
        } catch (error) {
          deps.logger.error('v1.follow_failed', { runId, error });
          write({ type: 'error', error: 'Internal error' });
          write({ type: 'done' });
        } finally {
          signal.removeEventListener('abort', disconnect);
          try {
            controller.close();
          } catch {
            // Already closed by the client.
          }
        }
      },
      cancel() {
        disconnect();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
        'X-Aivoy-Request-Id': requestId,
        ...corsHeaders(origin, 'POST, OPTIONS'),
        ...limitHeaders!,
      },
    });
  });

  return app;
}
