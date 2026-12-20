import type { Db } from '@aivoy/db';
import { ClientToolResultsRequest, SendMessageRequest, type ConversationResponse, type PublicConfig, type SessionResponse } from '@aivoy/protocol';
import { loadChatContext, parseBearer, resolveKey, resolveKeyById, RuntimeError, type ChatContext, type KeyContext, type RunManager } from '@aivoy/runtime-core';
import type { KeyProvider } from '@aivoy/secrets';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { afterSeqOf, corsHeaders, errorBody, sseResponse, toErrorResponse, type StreamDeps } from '../http';
import type { SessionClaims, SessionSigner } from '../session';

export interface V2Deps extends StreamDeps {
  db: Db;
  keys: KeyProvider;
  manager: RunManager;
  sessions: SessionSigner;
}

const METHODS = 'GET, POST, OPTIONS';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids are UUIDs; anything else is a 404 without a database round trip. */
function idParam(c: Context, what: string): string {
  const id = c.req.param('id');
  if (!id || !UUID.test(id)) throw new RuntimeError('not_found', `${what} not found`, 404);
  return id;
}

export function publicConfig(ctx: Pick<ChatContext, 'snapshot' | 'environment' | 'release'>): PublicConfig {
  const { persona, ui } = ctx.snapshot;
  return {
    assistant: {
      name: persona.name,
      avatarUrl: persona.avatarUrl,
      greeting: persona.greeting,
      suggestedPrompts: persona.suggestedPrompts,
      theme: ui.theme,
      enabledClientTools: ui.enabledClientTools,
    },
    release: { environment: ctx.environment.slug, version: ctx.release.version },
  };
}

/**
 * Wire protocol v2 (v2.md §15). A page exchanges its publishable key for a
 * short-lived session token, then creates conversations and streams runs
 * with it. Every route checks the session's key on each request.
 */
export function v2Routes(deps: V2Deps) {
  const app = new Hono();
  const cors = (c: Context) => corsHeaders(c.req.header('origin'), METHODS);
  const fail = (c: Context, error: unknown, headers: Record<string, string> = {}) => toErrorResponse(error, deps.logger, { ...cors(c), ...headers });

  app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => Response.json(errorBody('invalid_request', 'Request body too large'), { status: 413, headers: cors(c) }) }));
  app.options('*', (c) => new Response(null, { status: 204, headers: cors(c) }));

  /** Verifies the session token, its origin and its key. */
  async function session(c: Context): Promise<{ claims: SessionClaims; key: KeyContext }> {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
    const claims = await deps.sessions.verify(token);
    const origin = c.req.header('origin') ?? null;
    if (claims.origin && origin !== claims.origin) throw new RuntimeError('origin_not_allowed', 'This session belongs to another origin', 403);
    const key = await resolveKeyById(deps.db, claims.keyId, claims.organizationId);
    if (key.environment.id !== claims.environmentId) throw new RuntimeError('invalid_session', 'Invalid session token', 401);
    return { claims, key };
  }

  async function ownedRun(c: Context, claims: SessionClaims) {
    const runId = idParam(c, 'Run');
    const run = await deps.manager.store.getRun(runId);
    if (!run || run.organizationId !== claims.organizationId || !run.conversationId) throw new RuntimeError('not_found', 'Run not found', 404);
    const conversation = await deps.manager.store.getConversation(run.conversationId, claims.sessionId);
    if (!conversation) throw new RuntimeError('not_found', 'Run not found', 404);
    return run;
  }

  app.post('/session', async (c) => {
    try {
      const origin = c.req.header('origin') ?? null;
      const key = await resolveKey(deps.db, parseBearer(c.req.header('authorization')), origin);
      // Fails with 409 when nothing is published, so a page learns it before the first message.
      const ctx = await loadChatContext(deps.db, deps.keys, key, { decrypt: false });
      const issued = await deps.sessions.issue({ organizationId: key.organization.id, environmentId: key.environment.id, keyId: key.key.id, origin });
      const body: SessionResponse = { token: issued.token, sessionId: issued.claims.sessionId, expiresAt: issued.expiresAt.toISOString(), config: publicConfig(ctx) };
      return c.json(body, 201, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/conversations', async (c) => {
    try {
      const { claims, key } = await session(c);
      const row = await deps.manager.store.createConversation({ organizationId: key.organization.id, environmentId: key.environment.id, keyId: key.key.id, sessionId: claims.sessionId });
      const body: ConversationResponse = { id: row.id, createdAt: row.createdAt.toISOString(), messages: [], activeRunId: null };
      return c.json(body, 201, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get('/conversations/:id', async (c) => {
    try {
      const { claims } = await session(c);
      const row = await deps.manager.store.getConversation(idParam(c, 'Conversation'), claims.sessionId);
      if (!row) throw new RuntimeError('not_found', 'Conversation not found', 404);
      const [messages, activeRunId] = await Promise.all([deps.manager.store.displayMessages(row.id), deps.manager.store.activeRunFor(row.id)]);
      const body: ConversationResponse = { id: row.id, createdAt: row.createdAt.toISOString(), messages, activeRunId };
      return c.json(body, 200, { ...cors(c), 'Cache-Control': 'no-store' });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/conversations/:id/messages', async (c) => {
    let limitHeaders: Record<string, string> = {};
    try {
      const { claims, key } = await session(c);
      const body = SendMessageRequest.parse(await c.req.json());
      const conversation = await deps.manager.store.getConversation(idParam(c, 'Conversation'), claims.sessionId);
      if (!conversation) throw new RuntimeError('not_found', 'Conversation not found', 404);
      const ctx = await loadChatContext(deps.db, deps.keys, key);
      const limits = await deps.manager.checkLimits(ctx);
      limitHeaders = limits.headers;
      if (limits.error) throw limits.error;
      const { runId } = await deps.manager.startTurn(ctx, conversation.id, body.text, body.clientTools);
      return sseResponse(deps, runId, 0, c.req.raw.signal, { ...cors(c), ...limitHeaders, 'X-Aivoy-Run-Id': runId });
    } catch (error) {
      return fail(c, error, limitHeaders);
    }
  });

  app.get('/runs/:id/events', async (c) => {
    try {
      const { claims } = await session(c);
      const after = afterSeqOf(c.req.header('last-event-id'), c.req.query('after'));
      const run = await ownedRun(c, claims);
      return sseResponse(deps, run.id, after, c.req.raw.signal, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/runs/:id/client-tool-results', async (c) => {
    try {
      const { claims, key } = await session(c);
      const body = ClientToolResultsRequest.parse(await c.req.json());
      const run = await ownedRun(c, claims);
      const ctx = await loadChatContext(deps.db, deps.keys, key);
      const { afterSeq } = await deps.manager.resume(ctx, run.id, body.results);
      return sseResponse(deps, run.id, afterSeq, c.req.raw.signal, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/runs/:id/cancel', async (c) => {
    try {
      const { claims } = await session(c);
      const run = await ownedRun(c, claims);
      await deps.manager.cancel(run.id);
      return c.json({ ok: true }, 202, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  return app;
}
