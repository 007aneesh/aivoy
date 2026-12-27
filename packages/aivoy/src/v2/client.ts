import { parseSse } from '@aivoy/protocol';
import { Readiness } from '../core/readiness';
import { V2Error } from './error';
import type { ClientToolDef, ConversationListResponse, ConversationResponse, ErrorBody, PublicConfig, RunEvent, SessionResponse } from './wire';

export { V2Error };

export interface V2ClientOptions {
  /** The console's address with `/embed`, e.g. `https://aivoy.example.com/embed`, or the runtime's origin. */
  host: string;
  /** Publishable key (`pk_...`). */
  publishableKey: string;
  /**
   * Returns an identity token for the signed-in visitor, signed by your server
   * with `@aivoy/server`, or null for an anonymous visitor. Called when a
   * session starts and on `identify()`.
   */
  getUserToken?: () => Promise<string | null> | string | null;
  /** Where the session survives reloads. Default `localStorage`; null keeps it in memory. */
  storage?: Storage | null;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface StoredSession {
  token: string;
  sessionId: string;
  expiresAt: number;
  userId: string | null;
}

export interface StreamedEvent {
  seq: number;
  event: RunEvent;
}

/** Renew the token this long before it expires. */
const RENEW_BEFORE_MS = 60_000;
/** Waits before reconnecting a dropped stream. Reset when events arrive. */
const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000];

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // Blocked third-party storage.
  }
}

/**
 * Client for the v2 wire protocol (docs/architecture/m3-plan.md). Owns the
 * session: starts it, renews the short-lived token before it expires and
 * after a 401, and starts over when the session ended. Streams run events
 * and reconnects a dropped stream from the last event it saw.
 */
export class V2Client {
  config: PublicConfig | null = null;
  /**
   * Wakes a chat service that sleeps, and holds requests until it is up. Only
   * the console can do that, so null when `host` is the runtime itself.
   */
  readonly readiness: Readiness | null;
  private session: StoredSession | null = null;
  private pending: Promise<StoredSession> | null = null;
  /** Raised by `logout`, so a session requested before it is never stored. */
  private epoch = 0;
  private readonly host: string;
  private readonly storageKey: string;
  private readonly storage: Storage | null;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: V2ClientOptions) {
    this.host = opts.host.replace(/\/$/, '');
    this.storageKey = `aivoy:v2:session:${opts.publishableKey.slice(0, 16)}`;
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    const doFetch: typeof fetch = opts.fetch ?? ((...args) => fetch(...args));
    this.readiness = this.host.endsWith('/embed') ? new Readiness({ url: `${this.host}/v1/ready`, fetch: doFetch, now: this.now, sleep: this.sleep }) : null;
    this.doFetch = this.readiness?.fetch ?? doFetch;
    this.session = this.readStored();
  }

  /** The current session id, once one exists. */
  get sessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  /** Identified end user's id in your system, or null. */
  get userId(): string | null {
    return this.session?.userId ?? null;
  }

  /**
   * Makes sure a usable session exists and returns the public config. Reuses
   * a stored session (renewing its token if needed) or starts a new one.
   */
  async connect(): Promise<PublicConfig> {
    await this.ensureSession();
    if (!this.config) await this.renew();
    return this.config!;
  }

  /** Attaches the signed-in visitor (from `getUserToken`) to the session and its conversations. */
  async identify(): Promise<void> {
    const epoch = this.epoch;
    const user = await this.userToken();
    if (!user) return;
    // A session may be starting, for up to minutes when the service sleeps. Join it instead of racing it.
    await this.pending?.catch(() => {});
    if (epoch !== this.epoch) return; // Signed out meanwhile.
    if (!this.session) {
      await this.start(user);
      return;
    }
    try {
      await this.renew(user);
    } catch (e) {
      // The session belongs to someone else (shared computer) or ended: start fresh as this user.
      if (e instanceof V2Error && (e.code === 'identity_mismatch' || e.code === 'invalid_session')) {
        this.forget();
        await this.start(user);
        return;
      }
      throw e;
    }
  }

  /** Forgets the session. The next call starts an anonymous one (or asks `getUserToken` again). */
  logout(): void {
    this.epoch++;
    this.pending = null;
    this.forget();
  }

  createConversation(): Promise<ConversationResponse> {
    return this.json<ConversationResponse>('POST', '/v2/conversations');
  }

  getConversation(id: string): Promise<ConversationResponse> {
    return this.json<ConversationResponse>('GET', `/v2/conversations/${encodeURIComponent(id)}`);
  }

  listConversations(): Promise<ConversationListResponse> {
    return this.json<ConversationListResponse>('GET', '/v2/conversations');
  }

  async cancel(runId: string): Promise<void> {
    await this.json('POST', `/v2/runs/${encodeURIComponent(runId)}/cancel`);
  }

  /** Sends a message and streams the run it starts. */
  sendMessage(conversationId: string, text: string, clientTools: ClientToolDef[], signal: AbortSignal): AsyncIterable<StreamedEvent> {
    return this.stream(`/v2/conversations/${encodeURIComponent(conversationId)}/messages`, { text, clientTools }, signal);
  }

  /** Posts client tool results and streams the rest of the run. */
  submitToolResults(runId: string, results: { callId: string; output: unknown; isError: boolean }[], signal: AbortSignal): AsyncIterable<StreamedEvent> {
    return this.stream(`/v2/runs/${encodeURIComponent(runId)}/client-tool-results`, { results }, signal, runId);
  }

  /** Streams a run's events after `afterSeq`, for example a run still going after a reload. */
  follow(runId: string, afterSeq: number, signal: AbortSignal): AsyncIterable<StreamedEvent> {
    return this.stream(null, null, signal, runId, afterSeq);
  }

  // --- streaming -------------------------------------------------------------

  /**
   * Opens a stream with a POST (or, with `path` null, by following `runId`),
   * yields events, and reconnects with `Last-Event-ID` when the connection
   * drops before the run's terminal event.
   */
  private async *stream(path: string | null, body: unknown, signal: AbortSignal, knownRunId: string | null = null, afterSeq = 0): AsyncIterable<StreamedEvent> {
    let runId = knownRunId;
    let lastSeq = afterSeq;
    let attempt = 0;
    let first = path !== null;

    while (true) {
      let res: Response;
      try {
        res = first
          ? await this.request('POST', path!, body, signal, { Accept: 'text/event-stream' })
          : await this.request('GET', `/v2/runs/${encodeURIComponent(runId!)}/events?after=${lastSeq}`, undefined, signal, {
              Accept: 'text/event-stream',
              'Last-Event-ID': String(lastSeq),
            });
      } catch (e) {
        // The opening POST is not retried: it may have started a run. Errors from the server are final.
        if (first || e instanceof V2Error || signal.aborted || attempt >= RECONNECT_DELAYS_MS.length) throw e;
        await this.sleep(RECONNECT_DELAYS_MS[attempt++]!);
        continue;
      }
      if (first) runId = res.headers.get('x-aivoy-run-id') ?? runId;
      first = false;

      let ended = false;
      try {
        for await (const item of this.readEvents(res, signal)) {
          attempt = 0;
          if (item.event.type === 'run.started') runId = item.event.runId;
          if (item.seq > lastSeq) lastSeq = item.seq;
          else if (item.seq <= lastSeq && item.seq !== 0) continue; // already seen after a reconnect
          yield item;
          if (item.event.type === 'run.completed') {
            ended = true;
            break;
          }
        }
      } catch (e) {
        if (signal.aborted) throw e;
        // Network drop mid-stream: fall through to reconnect.
      }
      if (ended || signal.aborted) return;
      if (!runId) throw new V2Error('internal', 'The connection closed before the answer started. Try again.', 0, true);
      if (attempt >= RECONNECT_DELAYS_MS.length) throw new V2Error('internal', 'Lost the connection to the assistant. Try again.', 0, true);
      await this.sleep(RECONNECT_DELAYS_MS[attempt++]!);
    }
  }

  private async *readEvents(res: Response, signal: AbortSignal): AsyncIterable<StreamedEvent> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const onAbort = () => void reader.cancel().catch(() => {});
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSse(buffer, { lenient: true });
        buffer = rest;
        for (const e of events) yield { seq: e.id ?? 0, event: e.event as RunEvent };
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  // --- requests --------------------------------------------------------------

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    return (await res.json()) as T;
  }

  /** One authenticated request. Renews the token once on a 401 and retries. */
  private async request(method: string, path: string, body?: unknown, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
    for (let retried = false; ; retried = true) {
      const session = await this.ensureSession();
      const res = await this.doFetch(`${this.host}${path}`, {
        method,
        headers: { Authorization: `Bearer ${session.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
      if (res.ok) return res;
      const error = await toError(res);
      if (error.code === 'invalid_session' && !retried) {
        await this.recover();
        continue;
      }
      throw error;
    }
  }

  /** A session with a token that is not about to expire. Concurrent callers share one start or renewal. */
  private async ensureSession(): Promise<StoredSession> {
    if (this.session && this.session.expiresAt - this.now() > RENEW_BEFORE_MS) return this.session;
    if (this.pending) return this.pending;
    const pending = this.openSession().finally(() => {
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
    return pending;
  }

  private async openSession(): Promise<StoredSession> {
    const epoch = this.epoch;
    if (this.session) {
      try {
        return await this.renew();
      } catch (e) {
        if (!(e instanceof V2Error) || e.code !== 'invalid_session') throw e;
        this.forget();
      }
    }
    return this.start(await this.userToken(), epoch);
  }

  /** After a 401: renew, or start over when the session ended. */
  private async recover(): Promise<void> {
    if (this.session) this.session = { ...this.session, expiresAt: 0 };
    await this.ensureSession();
  }

  private async start(user: string | null, epoch = this.epoch): Promise<StoredSession> {
    const res = await this.doFetch(`${this.host}/v2/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.opts.publishableKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(user ? { user } : {}),
    });
    if (!res.ok) throw await toError(res);
    return this.store((await res.json()) as SessionResponse, epoch);
  }

  private async renew(user?: string | null): Promise<StoredSession> {
    if (!this.session) return this.start(user ?? (await this.userToken()));
    const epoch = this.epoch;
    const res = await this.doFetch(`${this.host}/v2/session/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(user ? { user } : {}),
    });
    if (!res.ok) throw await toError(res);
    return this.store((await res.json()) as SessionResponse, epoch);
  }

  private async userToken(): Promise<string | null> {
    return (await this.opts.getUserToken?.()) ?? null;
  }

  private store(body: SessionResponse, epoch: number): StoredSession {
    if (epoch !== this.epoch) throw new V2Error('signed_out', 'You signed out. Send the message again to start a new chat.', 401, false);
    this.config = body.config;
    this.session = { token: body.token, sessionId: body.sessionId, expiresAt: Date.parse(body.expiresAt), userId: body.user?.id ?? null };
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(this.session));
    } catch {
      // Storage full or blocked: the session lives for this page only.
    }
    return this.session;
  }

  private readStored(): StoredSession | null {
    try {
      const raw = this.storage?.getItem(this.storageKey);
      if (!raw) return null;
      const s = JSON.parse(raw) as StoredSession;
      return typeof s.token === 'string' && typeof s.sessionId === 'string' && typeof s.expiresAt === 'number' ? s : null;
    } catch {
      return null;
    }
  }

  private forget() {
    this.session = null;
    this.config = null;
    try {
      this.storage?.removeItem(this.storageKey);
    } catch {
      // Ignore.
    }
  }
}

async function toError(res: Response): Promise<V2Error> {
  let body: Partial<ErrorBody> = {};
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    // Not JSON (a proxy's error page).
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  const e = body.error;
  return new V2Error(
    e?.code ?? (res.status >= 500 ? 'internal' : 'invalid_request'),
    e?.message ?? `The assistant is unavailable (HTTP ${res.status}). Try again.`,
    res.status,
    e?.retryable ?? res.status >= 500,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  );
}
