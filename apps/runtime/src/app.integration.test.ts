/**
 * The runtime's HTTP surface against a real Postgres, with a scripted model
 * and a real signed webhook on a local server. Covers the v1 contract the
 * existing widget depends on and the v2 session, conversation, SSE resume,
 * client tool and cancel routes. Needs TEST_DATABASE_URL.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import { ModelError, type ModelEvent, type ModelPort } from '@aivoy/llm';
import { ClientAddressSigner } from '@aivoy/net/client-address';
import { createLogger } from '@aivoy/observability';
import { parseSse, type RunEvent } from '@aivoy/protocol';
import { ContextLoader, IdentityVerifier, LimitPolicy, MemoryBus, MemoryRateLimiter, RunManager, SessionStore, type LimitDefaults } from '@aivoy/runtime-core';
import { credentialAad, encryptSecret, generateIdentityKey, LocalKeyProvider, sealWebhookSecret } from '@aivoy/secrets';
import { signIdentityToken } from '@aivoy/server';
import { SignJWT } from 'jose';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app';
import { V1ChatBody } from './routes/v1';
import { SessionSigner } from './session';

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'https://shop.example';
const masterKey = Buffer.alloc(32, 9).toString('base64');
const keys = new LocalKeyProvider({ masterKey });
const warnings: string[] = [];
const logger = createLogger({ level: 'warn', write: (line) => void warnings.push(line) });
const clientAddress = new ClientAddressSigner(masterKey);

type Step = ModelEvent[] | Error | 'block';
const script: Step[] = [];
const model: ModelPort = {
  async *stream(req) {
    const step = script.shift();
    if (!step) throw new Error('model called more often than scripted');
    if (step instanceof Error) throw step;
    if (step === 'block') {
      yield { type: 'text-delta', text: 'Let me think' };
      await new Promise<void>((_, reject) => req.signal?.addEventListener('abort', () => reject(new ModelError('cancelled', 'aborted')), { once: true }));
      return;
    }
    for (const e of step) yield e;
  },
};
const limitDefaults: LimitDefaults = {
  ipPerMinute: 1_000,
  sessionPerMinute: 1_000,
  messagesPerSession: 200,
  keySessionsPerMinute: 1_000,
  keyPerMinute: 1_000,
  orgPerMinute: 1_000,
  orgConcurrentRuns: 100,
};
const usage: ModelEvent = { type: 'usage', input: 10, output: 5, costMicros: 1 };
const finish = (reason: 'stop' | 'tool_calls' = 'stop'): ModelEvent => ({ type: 'finish', reason, model: 'gpt-4o-mini', provider: 'openai' });
const say = (text: string): ModelEvent[] => [{ type: 'text-delta', text }, usage, finish()];
const call = (id: string, name: string, args: Record<string, unknown> = {}): ModelEvent[] => [{ type: 'tool-call', id, name, args }, usage, finish('tool_calls')];

describe.skipIf(!url)('runtime HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let manager: RunManager;
  let bus: MemoryBus;
  let webhook: Server;
  const hooks: { headers: IncomingMessage['headers']; body: string }[] = [];
  let signingSecret: string;
  let pk: string;
  let unpublishedPk: string;
  let keyId: string;
  let orgId: string;
  let devId: string;
  let identityKid: string;
  let identitySecret: string;
  let clock = Date.now();
  const sessions = new SessionSigner(masterKey, () => clock);

  beforeAll(async () => {
    const name = `aivoy_test_runtime_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    await runMigrations({ url: target.toString(), ssl: 'auto' });
    database = createDatabase({ url: target.toString(), ssl: 'auto', poolMax: 5 } as Parameters<typeof createDatabase>[0]);

    webhook = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        hooks.push({ headers: req.headers, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify([{ id: 's1', title: 'Sea View', price: { amount: 4200, currency: 'INR' }, long: 'x'.repeat(200) }]));
      });
    });
    await new Promise<void>((r) => webhook.listen(0, '127.0.0.1', r));
    const hookUrl = `http://127.0.0.1:${(webhook.address() as AddressInfo).port}/aivoy/tools/stays`;

    const { db } = database;
    signingSecret = randomBytes(16).toString('hex');
    const shopId = crypto.randomUUID();
    const [org] = await db.insert(schema.organizations).values({ id: shopId, name: 'Shop', ...(await sealWebhookSecret(keys, shopId, signingSecret)) }).returning();
    const [dev] = await db.insert(schema.environments).values({ organizationId: org!.id, slug: 'development', name: 'Development' }).returning();
    const [prod] = await db.insert(schema.environments).values({ organizationId: org!.id, slug: 'production', name: 'Production' }).returning();
    const sealed = await encryptSecret(keys, 'sk-live-secret', credentialAad(org!.id));
    const [cred] = await db
      .insert(schema.providerCredentials)
      .values({ organizationId: org!.id, provider: 'openai', label: 'main', encryptedKey: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyProvider: sealed.keyProvider, keyId: sealed.keyId, model: 'gpt-4o-mini' })
      .returning();
    const [assistant] = await db.insert(schema.assistants).values({ organizationId: org!.id, name: 'Stay Bot' }).returning();
    const snapshot = {
      schemaVersion: 1,
      persona: { name: 'Stay Bot', avatarUrl: null, greeting: 'Hi!', suggestedPrompts: ['Stays in Goa'], instructions: null },
      model: { credentialId: cred!.id, provider: 'openai', model: 'gpt-4o-mini', baseUrl: null },
      tools: [{ id: crypto.randomUUID(), name: 'getStays', description: 'Find stays', inputSchema: { type: 'object' }, webhookUrl: hookUrl, renderAs: 'listing' }],
      ui: { theme: { accent: '#0a0' }, enabledClientTools: ['getLocation'] },
    };
    const [version] = await db.insert(schema.assistantVersions).values({ organizationId: org!.id, assistantId: assistant!.id, version: 1, schemaVersion: 1, snapshot }).returning();
    await db.update(schema.environments).set({ activeVersionId: version!.id }).where(eq(schema.environments.id, dev!.id));
    pk = `pk_test_${randomBytes(8).toString('hex')}`;
    unpublishedPk = `pk_test_${randomBytes(8).toString('hex')}`;
    const [key] = await db.insert(schema.publishableKeys).values({ organizationId: org!.id, environmentId: dev!.id, publicToken: pk, allowedOrigins: [ORIGIN], monthlyMessageCap: 50 }).returning();
    keyId = key!.id;
    orgId = org!.id;
    devId = dev!.id;
    const ik = await generateIdentityKey(keys, org!.id);
    await db.insert(schema.identitySigningKeys).values({ organizationId: org!.id, environmentId: dev!.id, kid: ik.kid, encryptedSecret: ik.sealed.ciphertext, wrappedKey: ik.sealed.wrappedKey!, keyProvider: ik.sealed.keyProvider!, keyId: ik.sealed.keyId! });
    identityKid = ik.kid;
    identitySecret = ik.secret;
    await db.insert(schema.publishableKeys).values({ organizationId: org!.id, environmentId: prod!.id, publicToken: unpublishedPk });

    bus = new MemoryBus();
    manager = new RunManager({ webhookAllowPrivate: true, db, bus, model, logger, coalesce: { ms: 5, chars: 256 } });
    app = createApp({
      bus,
      loader: new ContextLoader(db, keys),
      limits: new LimitPolicy({ db, limiter: new MemoryRateLimiter(), defaults: limitDefaults }),
      limitDefaults,
      identity: new IdentityVerifier(db, keys),
      sessionStore: new SessionStore(db),
      manager,
      sessions,
      sessionMaxHours: 24,
      trustProxy: 0,
      clientAddress,
      logger,
      health: async () => ({ status: 'ok', checks: { database: { status: 'ok', latencyMs: 1, required: true } } }),
    });
  });

  afterAll(async () => {
    await manager?.drain(1_000);
    webhook?.close();
    await database?.close();
  });

  beforeEach(() => {
    script.length = 0;
    clock = Date.now();
  });

  const v1Chat = (body: unknown, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    app.request('/embed/v1/chat', { method: 'POST', headers: { Authorization: `Bearer ${pk}`, Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), ...init });
  const ndjson = async (res: Response) => (await res.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const sse = async (res: Response): Promise<{ id: number | null; event: RunEvent }[]> => parseSse(await res.text()).events;

  async function newSession(origin = ORIGIN) {
    const res = await app.request('/v2/session', { method: 'POST', headers: { Authorization: `Bearer ${pk}`, Origin: origin } });
    expect(res.status).toBe(201);
    return (await res.json()) as { token: string; sessionId: string; expiresAt: string; config: Record<string, unknown> };
  }
  const authed = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, Origin: ORIGIN, 'Content-Type': 'application/json', ...extra });

  describe('health', () => {
    it('answers liveness and readiness', async () => {
      expect(await (await app.request('/api/live')).json()).toEqual({ status: 'ok' });
      const res = await app.request('/api/health');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok', checks: { database: 'ok' }, bus: 'memory', runsInFlight: 0 });
    });
  });

  describe('v1 compatibility', () => {
    it('serves the published config with CORS', async () => {
      const res = await app.request('/embed/v1/config', { headers: { Authorization: `Bearer ${pk}`, Origin: ORIGIN } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      expect(await res.json()).toEqual({
        assistant: { name: 'Stay Bot', avatarUrl: null, greeting: 'Hi!', suggestedPrompts: ['Stays in Goa'], theme: { accent: '#0a0' }, enabledClientTools: ['getLocation'] },
        release: { environment: 'development', version: 1 },
      });
    });

    it('keeps v1 error bodies and statuses', async () => {
      const cases: [Record<string, string>, number, RegExp][] = [
        [{}, 401, /Missing or malformed/],
        [{ Authorization: 'Bearer pk_nope' }, 401, /Invalid or revoked/],
        [{ Authorization: `Bearer ${pk}`, Origin: 'https://evil.example' }, 403, /not allowed/],
        [{ Authorization: `Bearer ${unpublishedPk}` }, 409, /Nothing is published to Production/],
      ];
      for (const [headers, status, message] of cases) {
        const res = await app.request('/embed/v1/config', { headers });
        expect(res.status).toBe(status);
        expect((await res.json()) as { error: string }).toEqual({ error: expect.stringMatching(message) });
      }
      const bad = await v1Chat({ messages: [] });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: expect.any(String) });
      expect((await app.request('/embed/v1/chat', { method: 'OPTIONS', headers: { Origin: ORIGIN } })).status).toBe(204);
    });

    it('answers a request full of junk briefly, without checking every item', async () => {
      const junk = Array<number>(400_000).fill(1);
      const hi = { role: 'user', content: 'hi' };
      for (const body of [{ messages: [hi], clientTools: junk }, { messages: junk }, { messages: [{ role: 'assistant', toolCalls: junk }] }]) {
        expect(V1ChatBody.safeParse(body).error!.issues.map((i) => i.code)).toEqual(['too_big']);
        const res = await v1Chat(body);
        expect(res.status).toBe(400);
        expect((await res.text()).length).toBeLessThan(2_000);
      }
      // Lists within their limits can still hold thousands of bad items.
      const nested = await v1Chat({ messages: Array(200).fill({ role: 'assistant', toolCalls: Array(100).fill({}) }) });
      expect(nested.status).toBe(400);
      expect((await nested.text()).length).toBeLessThan(2_000);

      const tools = (n: number) => ({ messages: [hi], clientTools: Array(n).fill({ name: 'locate' }) });
      expect(V1ChatBody.safeParse(tools(128)).success).toBe(true);
      expect(V1ChatBody.safeParse(tools(129)).success).toBe(false);
    });

    it('streams a text reply as v1 chunks with rate limit headers', async () => {
      script.push(say('Hello from the runtime'));
      const res = await v1Chat({ messages: [{ role: 'user', content: 'hi' }] }, { 'X-Aivoy-Request-Id': 'req-1' });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/x-ndjson');
      expect(res.headers.get('x-aivoy-request-id')).toBe('req-1');
      expect(res.headers.get('x-ratelimit-limit')).toBe('50');
      expect(await ndjson(res)).toEqual([{ type: 'text', delta: 'Hello from the runtime' }, { type: 'done' }]);
    });

    it('calls the signed webhook and streams tool status, card and text in v1 order', async () => {
      hooks.length = 0;
      script.push(call('c1', 'getStays', { city: 'Goa' }), say('Here is one stay.'));
      const chunks = await ndjson(await v1Chat({ messages: [{ role: 'user', content: 'stays in Goa' }] }));
      expect(chunks).toEqual([
        { type: 'tool_status', id: 'c1', name: 'getStays', status: 'running', renderAs: 'listing' },
        { type: 'tool_status', id: 'c1', name: 'getStays', status: 'done', renderAs: 'listing' },
        { type: 'card', cardType: 'listing', data: [{ id: 's1', title: 'Sea View', price: { amount: 4200, currency: 'INR' }, long: 'x'.repeat(200) }] },
        { type: 'text', delta: 'Here is one stay.' },
        { type: 'done' },
      ]);
      // The webhook payload and signature are a public contract: field names and scheme are unchanged.
      expect(hooks).toHaveLength(1);
      const payload = JSON.parse(hooks[0]!.body) as Record<string, unknown>;
      expect(payload).toEqual({ tool: 'getStays', args: { city: 'Goa' }, tenantId: expect.any(String), tokenId: keyId });
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(hooks[0]!.headers['x-aivoy-signature']))!;
      expect(createHmac('sha256', signingSecret).update(`${t}.${hooks[0]!.body}`).digest('hex')).toBe(v1);
    });

    it('hands client tools to the widget and continues from the resent history', async () => {
      script.push(call('loc', 'getLocation'));
      const first = await ndjson(await v1Chat({ messages: [{ role: 'user', content: 'near me' }], clientTools: [{ name: 'getLocation', description: 'Browser location' }] }));
      expect(first).toEqual([{ type: 'client_tool_call', id: 'loc', name: 'getLocation', args: {} }, { type: 'done' }]);

      script.push(say('You are in Goa.'));
      const second = await ndjson(
        await v1Chat({
          messages: [
            { role: 'user', content: 'near me' },
            { role: 'assistant', toolCalls: [{ id: 'loc', name: 'getLocation', args: {} }] },
            { role: 'tool', toolCallId: 'loc', name: 'getLocation', result: { city: 'Goa' } },
          ],
          clientTools: [{ name: 'getLocation', description: 'Browser location' }],
        }),
      );
      expect(second).toEqual([{ type: 'text', delta: 'You are in Goa.' }, { type: 'done' }]);
    });

    it('sends a stable message instead of provider error text', async () => {
      script.push(new ModelError('auth_failed', 'Incorrect API key provided: sk-live-secret', { status: 401 }));
      const chunks = await ndjson(await v1Chat({ messages: [{ role: 'user', content: 'hi' }] }));
      expect(chunks).toEqual([{ type: 'error', error: 'The model provider rejected the configured API key.' }, { type: 'done' }]);
    });

    it('cancels the run when the widget disconnects', async () => {
      script.push('block');
      const ac = new AbortController();
      const res = await v1Chat({ messages: [{ role: 'user', content: 'long' }] }, {}, { signal: ac.signal });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => {});
      const runId = await latestV1RunId();
      await expect.poll(async () => (await manager.store.getRun(runId!))?.status, { timeout: 5_000 }).toBe('cancelled');
    });
  });

  async function latestV1RunId() {
    const rows = await database.db.select({ id: schema.runs.id, createdAt: schema.runs.createdAt }).from(schema.runs).where(eq(schema.runs.source, 'v1'));
    return rows.sort((a, b) => +b.createdAt - +a.createdAt)[0]?.id;
  }

  describe('v2', () => {
    it('issues a session bound to the origin, with the public config', async () => {
      const s = await newSession();
      expect(s.sessionId).toMatch(/^ses_/);
      expect(new Date(s.expiresAt).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
      expect(s.config).toMatchObject({ assistant: { name: 'Stay Bot' }, release: { version: 1 } });
      const wrongOrigin = await app.request('/v2/conversations', { method: 'POST', headers: { ...authed(s.token), Origin: 'https://evil.example' } });
      expect(wrongOrigin.status).toBe(403);
      expect(await wrongOrigin.json()).toEqual({ error: { code: 'origin_not_allowed', message: expect.any(String), retryable: false } });
    });

    it('rejects bad, expired and revoked sessions', async () => {
      const bad = await app.request('/v2/conversations', { method: 'POST', headers: authed('not-a-jwt') });
      expect(bad.status).toBe(401);
      const s = await newSession();
      clock += 16 * 60_000;
      const expired = await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) });
      expect(await expired.json()).toMatchObject({ error: { code: 'invalid_session', message: 'Session expired. Start a new session.' } });
    });

    it('streams a turn as SSE, stores it, and replays from Last-Event-ID', async () => {
      const s = await newSession();
      const convo = (await (await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).json()) as { id: string };
      script.push(call('c1', 'getStays', { city: 'Goa' }), say('One stay found.'));
      const res = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'stays in Goa' }) });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const runId = res.headers.get('x-aivoy-run-id')!;
      const events = await sse(res);
      expect(events.map((e) => e.event.type)).toEqual(['run.started', 'tool.started', 'tool.completed', 'ui.part', 'message.delta', 'run.completed']);
      expect(events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5, 6]);

      const replay = await sse(await app.request(`/v2/runs/${runId}/events`, { headers: authed(s.token, { 'Last-Event-ID': '4' }) }));
      expect(replay.map((e) => e.event.type)).toEqual(['message.delta', 'run.completed']);

      const conversation = (await (await app.request(`/v2/conversations/${convo.id}`, { headers: authed(s.token) })).json()) as { messages: { role: string; parts: { type: string }[] }[]; activeRunId: string | null };
      expect(conversation.activeRunId).toBeNull();
      expect(conversation.messages.map((m) => [m.role, m.parts.map((p) => p.type)])).toEqual([
        ['user', ['text']],
        ['assistant', ['tool', 'ui', 'text']],
      ]);

      // Another session cannot see this conversation or its runs.
      const other = await newSession();
      expect((await app.request(`/v2/conversations/${convo.id}`, { headers: authed(other.token) })).status).toBe(404);
      expect((await app.request(`/v2/runs/${runId}/events`, { headers: authed(other.token) })).status).toBe(404);
      expect((await app.request('/v2/runs/not-a-uuid/events', { headers: authed(other.token) })).status).toBe(404);
    });

    it('keeps running after the client disconnects, and resumes on reconnect', async () => {
      const s = await newSession();
      const convo = (await (await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).json()) as { id: string };
      script.push(say('Finished while you were away.'));
      const ac = new AbortController();
      const res = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'hi' }), signal: ac.signal });
      const runId = res.headers.get('x-aivoy-run-id')!;
      ac.abort();
      await res.body?.cancel().catch(() => {});
      await expect.poll(async () => (await manager.store.getRun(runId))?.status, { timeout: 5_000 }).toBe('completed');
      const replay = await sse(await app.request(`/v2/runs/${runId}/events?after=1`, { headers: authed(s.token) }));
      expect(replay.map((e) => e.event)).toEqual([
        { type: 'message.delta', text: 'Finished while you were away.' },
        { type: 'run.completed', reason: 'stop', usage: { inputTokens: 10, outputTokens: 5 } },
      ]);
    });

    it('pauses on a client tool and continues on its results', async () => {
      const s = await newSession();
      const convo = (await (await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).json()) as { id: string };
      script.push(call('loc', 'getLocation'));
      const first = await sse(
        await app.request(`/v2/conversations/${convo.id}/messages`, {
          method: 'POST',
          headers: authed(s.token),
          body: JSON.stringify({ text: 'near me', clientTools: [{ name: 'getLocation', description: 'Browser location' }] }),
        }),
      );
      expect(first.map((e) => e.event.type)).toEqual(['run.started', 'client_tool.requested', 'run.completed']);
      const runId = (first[0]!.event as { runId: string }).runId;
      const busy = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'again' }) });
      expect(busy.status).toBe(409);

      script.push(say('Goa it is.'));
      const rest = await sse(await app.request(`/v2/runs/${runId}/client-tool-results`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ results: [{ callId: 'loc', output: { city: 'Goa' } }] }) }));
      expect(rest.map((e) => e.event.type)).toEqual(['message.delta', 'run.completed']);
      expect(rest[0]!.id).toBe(first.at(-1)!.id! + 1);
      const again = await app.request(`/v2/runs/${runId}/client-tool-results`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ results: [{ callId: 'loc', output: {} }] }) });
      expect(await again.json()).toMatchObject({ error: { code: 'run_not_resumable' } });
    });

    it('cancels a running turn', async () => {
      const s = await newSession();
      const convo = (await (await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).json()) as { id: string };
      script.push('block');
      const res = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'long' }) });
      const runId = res.headers.get('x-aivoy-run-id')!;
      const cancel = await app.request(`/v2/runs/${runId}/cancel`, { method: 'POST', headers: authed(s.token) });
      expect(cancel.status).toBe(202);
      const events = await sse(res);
      expect(events.at(-1)!.event).toMatchObject({ type: 'run.completed', reason: 'cancelled' });
    });

    it('ends sessions of a revoked key once the console publishes the revocation', async () => {
      const s = await newSession();
      await database.db.update(schema.publishableKeys).set({ revokedAt: new Date() }).where(eq(schema.publishableKeys.id, keyId));
      // The console revokes and then publishes `inv:key:<id>`; without it the cached key lives up to 30 s.
      await bus.invalidate({ type: 'key', id: keyId });
      try {
        const res = await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) });
        expect(res.status).toBe(401);
      } finally {
        await database.db.update(schema.publishableKeys).set({ revokedAt: null }).where(eq(schema.publishableKeys.id, keyId));
        await bus.invalidate({ type: 'key', id: keyId });
      }
    });

    it('validates bodies with protocol errors', async () => {
      const s = await newSession();
      const convo = (await (await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).json()) as { id: string };
      const res = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: '' }) });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'invalid_request', retryable: false } });
      const notJson = await app.request(`/v2/conversations/${convo.id}/messages`, { method: 'POST', headers: authed(s.token), body: '{' });
      expect(notJson.status).toBe(400);
    });
  });

  describe('v2 identity, sessions and limits', () => {
    /** What a customer's backend signs for a signed-in visitor. */
    const identityToken = (sub: string, extra: { attributes?: Record<string, unknown> } = {}) =>
      signIdentityToken({ secret: identitySecret, kid: identityKid, user: { id: sub, email: `${sub}@shop.example`, name: sub, ...extra }, expiresIn: '10m' });
    const startSession = (body: unknown, headers: Record<string, string> = {}) =>
      app.request('/v2/session', { method: 'POST', headers: { Authorization: `Bearer ${pk}`, Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const refresh = (token: string, body: unknown = {}) => app.request('/v2/session/refresh', { method: 'POST', headers: authed(token), body: JSON.stringify(body) });
    const newConversation = async (token: string) => ((await (await app.request('/v2/conversations', { method: 'POST', headers: authed(token) })).json()) as { id: string }).id;
    const list = async (token: string) => ((await (await app.request('/v2/conversations', { headers: authed(token) })).json()) as { conversations: { id: string }[] }).conversations.map((c) => c.id);

    it('identifies a session from a signed identity token, and refuses a bad one', async () => {
      const res = await startSession({ user: await identityToken('cust-1') });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ sessionId: expect.stringMatching(/^ses_/), user: { id: 'cust-1' } });
      const anon = (await (await startSession({})).json()) as { user: unknown };
      expect(anon.user).toBeNull();
      const forged = await new SignJWT({}).setProtectedHeader({ alg: 'HS256', kid: identityKid }).setSubject('cust-1').setExpirationTime('10m').sign(new TextEncoder().encode('isk_guess'));
      const bad = await startSession({ user: forged });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toMatchObject({ error: { code: 'identity_invalid', retryable: false } });
      expect((await startSession({ user: 'x', extra: 1 })).status).toBe(400);
    });

    it('shows an end user their conversations from any session, and nobody else', async () => {
      const a = (await (await startSession({ user: await identityToken('cust-2') })).json()) as { token: string };
      const c1 = await newConversation(a.token);
      const b = (await (await startSession({ user: await identityToken('cust-2') })).json()) as { token: string };
      const c2 = await newConversation(b.token);
      expect((await list(b.token)).sort()).toEqual([c1, c2].sort());
      expect((await app.request(`/v2/conversations/${c1}`, { headers: authed(b.token) })).status).toBe(200);

      const stranger = (await (await startSession({ user: await identityToken('cust-3') })).json()) as { token: string };
      expect(await list(stranger.token)).toEqual([]);
      expect((await app.request(`/v2/conversations/${c1}`, { headers: authed(stranger.token) })).status).toBe(404);
      const anon = await newSession();
      expect(await list(anon.token)).toEqual([]);
    });

    it('sends the identified user to webhooks, and nothing extra for anonymous sessions', async () => {
      hooks.length = 0;
      const s = (await (await startSession({ user: await identityToken('cust-4', { attributes: { tier: 'gold' } }) })).json()) as { token: string };
      const convo = await newConversation(s.token);
      script.push(call('c1', 'getStays', { city: 'Goa' }), say('Done.'));
      await sse(await app.request(`/v2/conversations/${convo}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'stays' }) }));
      expect(JSON.parse(hooks[0]!.body)).toEqual({
        tool: 'getStays',
        args: { city: 'Goa' },
        tenantId: orgId,
        tokenId: keyId,
        user: { id: 'cust-4', email: 'cust-4@shop.example', name: 'cust-4', attributes: { tier: 'gold' } },
      });
    });

    it('refreshes an expired token within the session lifetime, and not after it ends', async () => {
      const s = await newSession();
      clock += 2 * 60 * 60_000;
      expect((await app.request('/v2/conversations', { method: 'POST', headers: authed(s.token) })).status).toBe(401);
      const res = await refresh(s.token);
      expect(res.status).toBe(200);
      const next = (await res.json()) as { token: string; sessionId: string };
      expect(next.sessionId).toBe(s.sessionId);
      expect((await app.request('/v2/conversations', { method: 'POST', headers: authed(next.token) })).status).toBe(201);

      await database.db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, s.sessionId.slice(4)));
      expect(await (await refresh(next.token)).json()).toMatchObject({ error: { code: 'invalid_session' } });
      const ended = await newSession();
      await database.db.update(schema.sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.sessions.id, ended.sessionId.slice(4)));
      expect((await refresh(ended.token)).status).toBe(401);
      expect((await refresh('not-a-jwt')).status).toBe(401);
    });

    it('attaches a visitor who signs in mid-chat, with their conversation, and refuses a second user', async () => {
      const s = await newSession();
      const convo = await newConversation(s.token);
      const res = await refresh(s.token, { user: await identityToken('cust-5') });
      expect(res.status).toBe(200);
      const signedIn = (await res.json()) as { token: string; user: { id: string } };
      expect(signedIn.user).toEqual({ id: 'cust-5' });
      // A later session of the same user sees the conversation started anonymously.
      const later = (await (await startSession({ user: await identityToken('cust-5') })).json()) as { token: string };
      expect(await list(later.token)).toContain(convo);

      const other = await refresh(signedIn.token, { user: await identityToken('cust-6') });
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ error: { code: 'identity_mismatch' } });
    });

    it('limits messages per session from the key, and ends with 429', async () => {
      const [capped] = await database.db
        .insert(schema.publishableKeys)
        .values({ organizationId: orgId, environmentId: devId, publicToken: `pk_test_${randomBytes(8).toString('hex')}`, allowedOrigins: [ORIGIN], messagesPerSession: 1 })
        .returning();
      const res = await app.request('/v2/session', { method: 'POST', headers: { Authorization: `Bearer ${capped!.publicToken}`, Origin: ORIGIN } });
      const s = (await res.json()) as { token: string };
      const convo = await newConversation(s.token);
      script.push(say('one'));
      const first = await app.request(`/v2/conversations/${convo}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'hi' }) });
      expect(first.status).toBe(200);
      await sse(first);
      const second = await app.request(`/v2/conversations/${convo}/messages`, { method: 'POST', headers: authed(s.token), body: JSON.stringify({ text: 'again' }) });
      expect(second.status).toBe(429);
      expect(await second.json()).toMatchObject({ error: { code: 'budget_exceeded' } });
    });

    it('rate limits by client address behind a trusted proxy, with Retry-After', async () => {
      const strict = createApp({
        bus,
        loader: new ContextLoader(database.db, keys),
        limits: new LimitPolicy({ db: database.db, limiter: new MemoryRateLimiter(), defaults: { ...limitDefaults, ipPerMinute: 2 } }),
        limitDefaults,
        identity: new IdentityVerifier(database.db, keys),
        sessionStore: new SessionStore(database.db),
        manager,
        sessions,
        sessionMaxHours: 24,
        trustProxy: 1,
        clientAddress,
        logger,
        health: async () => ({ status: 'ok', checks: {} }),
      });
      const from = (ip: string) => strict.request('/v2/session', { method: 'POST', headers: { Authorization: `Bearer ${pk}`, Origin: ORIGIN, 'X-Forwarded-For': `6.6.6.6, ${ip}` } });
      expect((await from('203.0.113.1')).status).toBe(201);
      expect((await from('203.0.113.1')).status).toBe(201);
      const limited = await from('203.0.113.1');
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await limited.json()).toMatchObject({ error: { code: 'rate_limited', retryable: true } });
      // Another address has its own bucket; the forged first hop is ignored.
      expect((await from('203.0.113.2')).status).toBe(201);

      // Through the console every visitor arrives from its address, so the one it signed counts.
      const viaConsole = (signed: string) => strict.request('/v2/session', { method: 'POST', headers: { Authorization: `Bearer ${pk}`, Origin: ORIGIN, 'X-Forwarded-For': '203.0.113.1', 'X-Aivoy-Client-Address': signed } });
      expect((await viaConsole(clientAddress.sign('198.51.100.1')!)).status).toBe(201);
      expect((await viaConsole(clientAddress.sign('198.51.100.2')!)).status).toBe(201);
      // An address signed by someone else is ignored, so its sender counts as themselves.
      warnings.length = 0;
      const forged = new ClientAddressSigner(randomBytes(32).toString('base64')).sign('198.51.100.3')!;
      expect((await viaConsole(forged)).status).toBe(429);
      expect((await viaConsole(forged)).status).toBe(429);
      expect(warnings.filter((w) => w.includes('client_address.unverified'))).toHaveLength(1);
    });
  });
});
