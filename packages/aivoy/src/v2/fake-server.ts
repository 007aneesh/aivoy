/**
 * An in-memory v2 server for the widget's tests: sessions, refresh,
 * conversations, runs streamed as SSE, client tool results, cancel. Follows
 * the runtime's contract (apps/runtime/src/routes/v2.ts). Test-only; not
 * exported from the package.
 */
import { sseFrame, type RunEvent } from '@aivoy/protocol';

interface Session {
  id: string;
  userId: string | null;
  ended: boolean;
}
interface Run {
  id: string;
  conversationId: string;
  steps: RunEvent[];
}
interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: unknown[];
  createdAt: string;
}

export interface FakeTurn {
  /** Events after `run.started`, ending with `run.completed`. */
  events: RunEvent[];
}

export class FakeServer {
  sessions = new Map<string, Session>();
  tokens = new Map<string, { sessionId: string; expiresAt: number }>();
  conversations = new Map<string, { sessionId: string; userId: string | null; messages: StoredMessage[] }>();
  runs = new Map<string, Run>();
  /** Scripted answers, one per message or tool-result post. */
  turns: FakeTurn[] = [];
  /** Requests seen, as `METHOD path`. */
  log: string[] = [];
  /** Last-Event-ID headers seen on reconnects. */
  lastEventIds: string[] = [];
  /** Cut the next N streams after this many frames. */
  dropAfter: number | null = null;
  dropCount = 0;
  /** Next request to a v2 route (not /session) answers 429 with this Retry-After. */
  rateLimitOnce: number | null = null;
  /** While set, open streams stay open after their last frame until it resolves. */
  hold: Promise<void> | null = null;
  /** Events appended to a run when a client follows it (the server kept generating). */
  tails = new Map<string, RunEvent[]>();
  now = 1_000_000;
  tokenTtlMs = 15 * 60_000;
  private seq = 0;

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.log.push(`${method} ${path}`);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const auth = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';

    if (path === '/v2/session' && method === 'POST') {
      if (!auth.startsWith('pk_')) return error(401, 'invalid_key', 'Invalid key');
      const userId = body.user ? this.userFrom(body.user) : null;
      if (body.user && !userId) return error(401, 'identity_invalid', 'Bad identity');
      const session: Session = { id: `ses_${this.nextId()}`, userId, ended: false };
      this.sessions.set(session.id, session);
      return json(201, this.issue(session));
    }

    if (path === '/v2/session/refresh' && method === 'POST') {
      const t = this.tokens.get(auth);
      const session = t ? this.sessions.get(t.sessionId) : undefined;
      if (!session || session.ended) return error(401, 'invalid_session', 'Session ended. Start a new session.');
      if (body.user) {
        const userId = this.userFrom(body.user);
        if (!userId) return error(401, 'identity_invalid', 'Bad identity');
        if (session.userId && session.userId !== userId) return error(409, 'identity_mismatch', 'Another user');
        session.userId = userId;
        for (const c of this.conversations.values()) if (c.sessionId === session.id) c.userId = userId;
      }
      return json(200, this.issue(session));
    }

    // Everything else needs a live token.
    const t = this.tokens.get(auth);
    if (!t) return error(401, 'invalid_session', 'Invalid session token');
    if (t.expiresAt <= this.now) return error(401, 'invalid_session', 'Session expired. Start a new session.');
    const session = this.sessions.get(t.sessionId)!;
    if (this.rateLimitOnce !== null) {
      const after = this.rateLimitOnce;
      this.rateLimitOnce = null;
      return error(429, 'rate_limited', `Too many messages. Try again in ${after} s.`, { 'Retry-After': String(after) }, true);
    }

    if (path === '/v2/conversations' && method === 'POST') {
      const id = this.nextId();
      this.conversations.set(id, { sessionId: session.id, userId: session.userId, messages: [] });
      return json(201, { id, createdAt: new Date(this.now).toISOString(), messages: [], activeRunId: null });
    }
    if (path === '/v2/conversations' && method === 'GET') {
      const list = [...this.conversations.entries()].filter(([, c]) => (session.userId ? c.userId === session.userId : c.sessionId === session.id));
      return json(200, { conversations: list.map(([id]) => ({ id, createdAt: new Date(this.now).toISOString(), lastMessageAt: new Date(this.now).toISOString() })) });
    }

    let m = /^\/v2\/conversations\/([^/]+)$/.exec(path);
    if (m && method === 'GET') {
      const c = this.visible(m[1]!, session);
      if (!c) return error(404, 'not_found', 'Conversation not found');
      const active = [...this.runs.values()].find((r) => r.conversationId === m![1] && r.steps.at(-1)?.type !== 'run.completed');
      return json(200, { id: m[1], createdAt: new Date(this.now).toISOString(), messages: c.messages, activeRunId: active?.id ?? null });
    }

    m = /^\/v2\/conversations\/([^/]+)\/messages$/.exec(path);
    if (m && method === 'POST') {
      const c = this.visible(m[1]!, session);
      if (!c) return error(404, 'not_found', 'Conversation not found');
      c.messages.push({ id: this.nextId(), role: 'user', parts: [{ type: 'text', text: body.text }], createdAt: new Date(this.now).toISOString() });
      const run: Run = { id: this.nextId(), conversationId: m[1]!, steps: [] };
      this.runs.set(run.id, run);
      run.steps.push({ type: 'run.started', runId: run.id, conversationId: m[1]! });
      this.play(run, c);
      return this.sse(run, 0, init.signal, { 'X-Aivoy-Run-Id': run.id });
    }

    m = /^\/v2\/runs\/([^/]+)\/events$/.exec(path);
    if (m && method === 'GET') {
      const run = this.runs.get(m[1]!);
      if (!run) return error(404, 'not_found', 'Run not found');
      this.lastEventIds.push(headers.get('last-event-id') ?? '');
      run.steps.push(...(this.tails.get(run.id) ?? []));
      this.tails.delete(run.id);
      return this.sse(run, Number(url.searchParams.get('after') ?? 0), init.signal);
    }

    m = /^\/v2\/runs\/([^/]+)\/client-tool-results$/.exec(path);
    if (m && method === 'POST') {
      const run = this.runs.get(m[1]!);
      if (!run) return error(404, 'not_found', 'Run not found');
      const after = run.steps.length;
      this.received.push(body.results);
      this.play(run, this.conversations.get(run.conversationId)!);
      return this.sse(run, after, init.signal);
    }

    m = /^\/v2\/runs\/([^/]+)\/cancel$/.exec(path);
    if (m && method === 'POST') {
      const run = this.runs.get(m[1]!);
      if (run && run.steps.at(-1)?.type !== 'run.completed') run.steps.push({ type: 'run.completed', reason: 'cancelled', usage: { inputTokens: 0, outputTokens: 0 } });
      return json(202, { ok: true });
    }

    return error(404, 'not_found', 'Not found');
  };

  /** Client tool results the server received, per post. */
  received: unknown[] = [];

  /** An identity token is `user:<id>` in this fake; anything else is invalid. */
  private userFrom(token: string): string | null {
    return token.startsWith('user:') ? token.slice(5) : null;
  }

  private visible(id: string, session: Session) {
    const c = this.conversations.get(id);
    if (!c) return null;
    return c.sessionId === session.id || (session.userId && c.userId === session.userId) ? c : null;
  }

  private play(run: Run, c: { messages: StoredMessage[] }) {
    const turn = this.turns.shift();
    if (!turn) throw new Error('FakeServer: no scripted turn left');
    run.steps.push(...turn.events);
    const text = turn.events.flatMap((e) => (e.type === 'message.delta' ? [e.text] : [])).join('');
    if (turn.events.at(-1)?.type === 'run.completed' && (turn.events.at(-1) as { reason: string }).reason !== 'awaiting_client_tool') {
      c.messages.push({ id: this.nextId(), role: 'assistant', parts: text ? [{ type: 'text', text }] : [], createdAt: new Date(this.now).toISOString() });
    }
  }

  private issue(session: Session) {
    const token = `tok_${this.nextId()}`;
    const expiresAt = this.now + this.tokenTtlMs;
    this.tokens.set(token, { sessionId: session.id, expiresAt });
    return {
      token,
      sessionId: session.id,
      expiresAt: new Date(expiresAt).toISOString(),
      config: { assistant: { name: 'Test Bot', avatarUrl: null, greeting: 'Hi', suggestedPrompts: [], theme: {}, enabledClientTools: [] }, release: { environment: 'production', version: 1 } },
      user: session.userId ? { id: session.userId } : null,
    };
  }

  /** Streams the run's steps after `after` (1-based seq), optionally cut short by `dropAfter`. */
  private sse(run: Run, after: number, signal: AbortSignal | null | undefined, extra: Record<string, string> = {}): Response {
    const frames = run.steps.slice(after).map((e, i) => sseFrame(after + i + 1, e));
    let cut = frames.length;
    if (this.dropAfter !== null && this.dropCount > 0) {
      cut = Math.min(cut, this.dropAfter);
      this.dropCount--;
    }
    const encoder = new TextEncoder();
    // Pull one frame at a time: `controller.error()` discards queued chunks, so a drop must come after they are read.
    const queue = frames.slice(0, cut);
    const drops = cut < frames.length;
    const hold = this.hold;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = queue.shift();
        if (next !== undefined) controller.enqueue(encoder.encode(next));
        else if (hold) await hold.then(() => controller.close());
        else if (drops) controller.error(new TypeError('network error'));
        else controller.close();
      },
    });
    signal?.addEventListener('abort', () => stream.cancel().catch(() => {}), { once: true });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', ...extra } });
  }

  private nextId() {
    return `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function error(status: number, code: string, message: string, headers: Record<string, string> = {}, retryable = false) {
  return json(status, { error: { code, message, retryable } }, headers);
}

/** In-memory `Storage`. */
export class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

export const usage = { inputTokens: 1, outputTokens: 1 };
export const done = (reason: 'stop' | 'awaiting_client_tool' | 'cancelled' = 'stop'): RunEvent => ({ type: 'run.completed', reason, usage });
export const delta = (text: string): RunEvent => ({ type: 'message.delta', text });
