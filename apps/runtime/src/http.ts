import { RETRYABLE, sseFrame, type ErrorBody, type ErrorCode } from '@aivoy/protocol';
import { followRun, RuntimeError, type EventBus, type RunStore } from '@aivoy/runtime-core';
import type { Logger } from '@aivoy/observability';
import { ZodError } from 'zod';

export function errorBody(code: ErrorCode, message: string): ErrorBody {
  return { error: { code, message, retryable: RETRYABLE.has(code) } };
}

/** Maps anything thrown by a v2 handler to a status and a public error body. Internal detail goes to the log only. */
export function toErrorResponse(error: unknown, logger: Logger, headers: Record<string, string> = {}): Response {
  let status = 500;
  let body = errorBody('internal', 'Something went wrong. Try again.');
  if (error instanceof RuntimeError) {
    status = error.status;
    body = errorBody(error.code, error.message);
    const retryAfter = (error as { retryAfterSec?: number }).retryAfterSec;
    if (retryAfter) headers = { ...headers, 'Retry-After': String(retryAfter) };
  } else if (error instanceof ZodError) {
    status = 400;
    body = errorBody('invalid_request', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  } else if (error instanceof SyntaxError) {
    status = 400;
    body = errorBody('invalid_request', 'Request body is not valid JSON');
  } else {
    logger.error('http.unhandled', { error });
  }
  return Response.json(body, { status, headers });
}

/**
 * CORS for the public APIs. The origin is checked against the key's allowlist
 * by the handlers; echoing it here only lets the browser read the answer.
 */
export function corsHeaders(origin: string | null | undefined, methods: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Last-Event-ID, X-Aivoy-Request-Id',
    'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After, X-Aivoy-Request-Id, X-Aivoy-Run-Id',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export interface StreamDeps {
  store: RunStore;
  bus: EventBus;
  logger: Logger;
  keepAliveMs: number;
}

/**
 * Streams a run as Server-Sent Events from `afterSeq`. The run executes
 * detached: a client that disconnects stops only this stream, and can
 * reconnect with `Last-Event-ID` on any instance.
 */
export function sseResponse(deps: StreamDeps, runId: string, afterSeq: number, requestSignal: AbortSignal, headers: Record<string, string>): Response {
  const encoder = new TextEncoder();
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  requestSignal.addEventListener('abort', onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        if (stop.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop.abort();
        }
      };
      // Reconnect quickly after a dropped connection; the event log makes it safe.
      send('retry: 1000\n\n');
      const keepAlive = setInterval(() => send(': keep-alive\n\n'), deps.keepAliveMs);
      try {
        for await (const { seq, event } of followRun(deps.store, deps.bus, runId, afterSeq, { signal: stop.signal })) send(sseFrame(seq, event));
      } catch (error) {
        deps.logger.error('sse.follow_failed', { runId, error });
      } finally {
        clearInterval(keepAlive);
        requestSignal.removeEventListener('abort', onAbort);
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      }
    },
    cancel() {
      stop.abort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
      ...headers,
    },
  });
}

/** `Last-Event-ID` (EventSource reconnects) or `?after=` (fetch clients). Zero means from the start. */
export function afterSeqOf(lastEventId: string | undefined, after: string | undefined): number {
  const raw = lastEventId ?? after;
  if (raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new RuntimeError('invalid_request', 'Last-Event-ID must be a non-negative integer', 400);
  return n;
}

/**
 * The client address for rate limits. With `trustProxy` 0 it is the socket's
 * peer and `X-Forwarded-For` is ignored, because a client can write that
 * header itself. With N trusted proxies it is the entry the outermost proxy
 * appended: N places from the right.
 */
export function clientIp(forwardedFor: string | null | undefined, socketAddress: string | null | undefined, trustProxy: number): string | null {
  if (trustProxy > 0 && forwardedFor) {
    const hops = forwardedFor.split(',').map((h) => h.trim()).filter(Boolean);
    const ip = hops[hops.length - trustProxy];
    if (ip) return ip;
  }
  return socketAddress ?? null;
}
