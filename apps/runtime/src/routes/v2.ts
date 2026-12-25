import type { EndUser } from '@aivoy/db';
import {
  ClientToolResultsRequest,
  SendMessageRequest,
  SessionRequest,
  type ConversationListResponse,
  type ConversationResponse,
  type PublicConfig,
  type SessionResponse,
} from '@aivoy/protocol';
import {
  effectiveLimits,
  parseBearer,
  publicSessionId,
  RuntimeError,
  sessionRowId,
  type ChatContext,
  type ContextLoader,
  type ConversationAccess,
  type EndUserScope,
  type IdentityVerifier,
  type KeyContext,
  type LimitDefaults,
  type LimitPolicy,
  type RunManager,
  type SessionStore,
} from '@aivoy/runtime-core';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { afterSeqOf, corsHeaders, errorBody, sseResponse, toErrorResponse, type StreamDeps } from '../http';
import type { SessionClaims, SessionSigner } from '../session';

export interface V2Deps extends StreamDeps {
  loader: ContextLoader;
  limits: LimitPolicy;
  limitDefaults: LimitDefaults;
  identity: IdentityVerifier;
  sessionStore: SessionStore;
  manager: RunManager;
  sessions: SessionSigner;
  /** Hours a session can be refreshed for after it started. */
  sessionMaxHours: number;
  /** The caller's address for rate limits (see `clientIp`). */
  ip(c: Context): string | null;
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

function scope(user: EndUser | null): EndUserScope | null {
  return user ? { id: user.externalId, email: user.email, name: user.name, attributes: user.attributes } : null;
}

/** Optional JSON body: an empty body is `{}`. */
async function optionalJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  return text.trim() ? JSON.parse(text) : {};
}

/**
 * Wire protocol v2 (v2.md §15). A page exchanges its publishable key (and,
 * for a signed-in visitor, an identity JWT from the customer's backend) for
 * a short-lived session token, then creates conversations and streams runs
 * with it. Every route checks the session's key on each request.
 */
export function v2Routes(deps: V2Deps) {
  const app = new Hono();
  const cors = (c: Context) => corsHeaders(c.req.header('origin'), METHODS);
  const fail = (c: Context, error: unknown, headers: Record<string, string> = {}) => toErrorResponse(error, deps.logger, { ...cors(c), ...headers });

  app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => Response.json(errorBody('invalid_request', 'Request body too large'), { status: 413, headers: cors(c) }) }));
  app.options('*', (c) => new Response(null, { status: 204, headers: cors(c) }));

  /** Verifies the session token, its origin and its key. */
  async function session(c: Context): Promise<{ claims: SessionClaims; key: KeyContext; access: ConversationAccess }> {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
    const claims = await deps.sessions.verify(token);
    const origin = c.req.header('origin') ?? null;
    if (claims.origin && origin !== claims.origin) throw new RuntimeError('origin_not_allowed', 'This session belongs to another origin', 403);
    const key = await deps.loader.byId(claims.keyId, claims.organizationId);
    if (key.environment.id !== claims.environmentId) throw new RuntimeError('invalid_session', 'Invalid session token', 401);
    return { claims, key, access: { sessionId: claims.sessionId, endUserId: claims.endUserId } };
  }

  /** The chat context for a session, with its end user for webhooks. */
  async function chat(key: KeyContext, claims: SessionClaims): Promise<ChatContext> {
    const ctx = await deps.loader.chatContext(key);
    if (!claims.endUserId) return ctx;
    return { ...ctx, user: scope(await deps.sessionStore.getEndUser(claims.endUserId)) };
  }

  async function ownedRun(c: Context, access: ConversationAccess, organizationId: string) {
    const runId = idParam(c, 'Run');
    const run = await deps.manager.store.getRun(runId);
    if (!run || run.organizationId !== organizationId || !run.conversationId) throw new RuntimeError('not_found', 'Run not found', 404);
    const conversation = await deps.manager.store.getConversation(run.conversationId, access);
    if (!conversation) throw new RuntimeError('not_found', 'Run not found', 404);
    return run;
  }

  /** Verifies an identity JWT for the key's environment and records the end user. */
  async function identify(key: KeyContext, jwt: string | undefined): Promise<EndUser | null> {
    if (!jwt) return null;
    const claims = await deps.identity.verify(jwt, key.environment.id);
    return deps.sessionStore.upsertEndUser({ organizationId: key.organization.id, environmentId: key.environment.id }, claims);
  }

  async function sessionBody(key: KeyContext, sessionRow: string, origin: string | null, user: EndUser | null, config: PublicConfig): Promise<SessionResponse> {
    const issued = await deps.sessions.issue({
      sessionId: publicSessionId(sessionRow),
      organizationId: key.organization.id,
      environmentId: key.environment.id,
      keyId: key.key.id,
      origin,
      endUserId: user?.id ?? null,
    });
    return { token: issued.token, sessionId: issued.claims.sessionId, expiresAt: issued.expiresAt.toISOString(), config, user: user ? { id: user.externalId } : null };
  }

  app.post('/session', async (c) => {
    try {
      const origin = c.req.header('origin') ?? null;
      const key = await deps.loader.byToken(parseBearer(c.req.header('authorization')), origin);
      const limited = await deps.limits.checkSession(key, deps.ip(c));
      if (limited) throw limited;
      const body = SessionRequest.parse(await optionalJson(c));
      // Fails with 409 when nothing is published, so a page learns it before the first message.
      const ctx = await deps.loader.chatContext(key, { decrypt: false });
      const user = await identify(key, body.user);
      const row = await deps.sessionStore.create({
        organizationId: key.organization.id,
        environmentId: key.environment.id,
        keyId: key.key.id,
        origin,
        endUserId: user?.id ?? null,
        maxHours: deps.sessionMaxHours,
      });
      return c.json(await sessionBody(key, row.id, origin, user, publicConfig(ctx)), 201, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  /**
   * A new token for a session, accepted until the session's absolute expiry
   * even after the old token expired. With `user`, attaches a visitor who
   * signed in mid-chat, and their earlier conversations in this session.
   */
  app.post('/session/refresh', async (c) => {
    try {
      const token = parseBearer(c.req.header('authorization'));
      if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
      const claims = await deps.sessions.verify(token, { allowExpired: true });
      const origin = c.req.header('origin') ?? null;
      if (claims.origin && origin !== claims.origin) throw new RuntimeError('origin_not_allowed', 'This session belongs to another origin', 403);
      const rowId = sessionRowId(claims.sessionId);
      const row = rowId ? await deps.sessionStore.get(rowId) : null;
      if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now() || row.keyId !== claims.keyId) {
        throw new RuntimeError('invalid_session', 'Session ended. Start a new session.', 401);
      }
      const key = await deps.loader.byId(claims.keyId, claims.organizationId);
      const body = SessionRequest.parse(await optionalJson(c));
      const ctx = await deps.loader.chatContext(key, { decrypt: false });
      let user = row.endUserId ? await deps.sessionStore.getEndUser(row.endUserId) : null;
      if (body.user) {
        const identified = (await identify(key, body.user))!;
        if (!(await deps.sessionStore.attachEndUser(row.id, identified.id))) {
          throw new RuntimeError('identity_mismatch', 'This session belongs to another user. Start a new session.', 409);
        }
        user = identified;
      }
      return c.json(await sessionBody(key, row.id, claims.origin, user, publicConfig(ctx)), 200, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get('/conversations', async (c) => {
    try {
      const { access } = await session(c);
      const rows = await deps.sessionStore.listConversations(access);
      const body: ConversationListResponse = {
        conversations: rows.map((r) => ({ id: r.id, createdAt: r.createdAt.toISOString(), lastMessageAt: r.lastMessageAt.toISOString() })),
      };
      return c.json(body, 200, { ...cors(c), 'Cache-Control': 'no-store' });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/conversations', async (c) => {
    try {
      const { claims, key } = await session(c);
      const row = await deps.manager.store.createConversation({
        organizationId: key.organization.id,
        environmentId: key.environment.id,
        keyId: key.key.id,
        sessionId: claims.sessionId,
        endUserId: claims.endUserId,
      });
      const body: ConversationResponse = { id: row.id, createdAt: row.createdAt.toISOString(), messages: [], activeRunId: null };
      return c.json(body, 201, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get('/conversations/:id', async (c) => {
    try {
      const { access } = await session(c);
      const row = await deps.manager.store.getConversation(idParam(c, 'Conversation'), access);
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
      const { claims, key, access } = await session(c);
      const body = SendMessageRequest.parse(await c.req.json());
      const conversation = await deps.manager.store.getConversation(idParam(c, 'Conversation'), access);
      if (!conversation) throw new RuntimeError('not_found', 'Conversation not found', 404);
      const ctx = await chat(key, claims);
      const limits = await deps.limits.checkMessage(key, { ip: deps.ip(c), sessionId: claims.sessionId });
      limitHeaders = limits.headers;
      if (limits.error) throw limits.error;
      const rowId = sessionRowId(claims.sessionId);
      const counted = rowId ? await deps.sessionStore.countMessage(rowId, effectiveLimits(key, deps.limitDefaults).messagesPerSession) : 'ended';
      if (counted === 'ended') throw new RuntimeError('invalid_session', 'Session ended. Start a new session.', 401);
      if (counted === 'session_cap') throw new RuntimeError('budget_exceeded', 'This chat reached its message limit. Start a new session to keep chatting.', 429);
      const { runId } = await deps.manager.startTurn(ctx, conversation.id, body.text, body.clientTools);
      return sseResponse(deps, runId, 0, c.req.raw.signal, { ...cors(c), ...limitHeaders, 'X-Aivoy-Run-Id': runId });
    } catch (error) {
      return fail(c, error, limitHeaders);
    }
  });

  app.get('/runs/:id/events', async (c) => {
    try {
      const { key, access } = await session(c);
      const after = afterSeqOf(c.req.header('last-event-id'), c.req.query('after'));
      const run = await ownedRun(c, access, key.organization.id);
      return sseResponse(deps, run.id, after, c.req.raw.signal, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/runs/:id/client-tool-results', async (c) => {
    try {
      const { claims, key, access } = await session(c);
      const body = ClientToolResultsRequest.parse(await c.req.json());
      const run = await ownedRun(c, access, key.organization.id);
      const ctx = await chat(key, claims);
      const { afterSeq } = await deps.manager.resume(ctx, run.id, body.results);
      return sseResponse(deps, run.id, afterSeq, c.req.raw.signal, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post('/runs/:id/cancel', async (c) => {
    try {
      const { key, access } = await session(c);
      const run = await ownedRun(c, access, key.organization.id);
      await deps.manager.cancel(run.id);
      return c.json({ ok: true }, 202, cors(c));
    } catch (error) {
      return fail(c, error);
    }
  });

  return app;
}
