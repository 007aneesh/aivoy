# M3 implementation plan: runtime and protocol v2

| | |
|---|---|
| Status | M3a built (see [As built](#m3a-as-built)); M3b built (see [M3b as built](#m3b-as-built)); M3c built (see [M3c as built](#m3c-as-built)) |
| Date | 2026-12-11 |
| Design | [v2 architecture §7, §9, §10, §13, §14, §15, §21](./v2.md#22-milestones) |

## Scope

From the milestone table: identity (session and end-user JWT), LLM gateway, agent state machine, server-side conversations, SSE resume, caching layers, rate limiter, v1 compatibility adapter. Done when v1 embeds work unchanged, a v2 client streams and survives reconnects, and platform overhead stays under 150 ms p95 under k6.

## Decisions agreed for M3

| Question | Decision |
|---|---|
| How to ship it | **Three stacked PRs.** M3a: runtime, gateway, protocol, conversations and runs, SSE resume, v1 adapter. M3b: identity JWTs, rate limiter, caching. M3c: v2 widget client and k6. |
| Where chat runs | **A separate Hono service, `apps/runtime`** ([ADR 0001](./adr/0001-runtime-as-separate-service.md)). The console never serves the chat hot path. `/embed/v1/*` on the console proxies to the runtime, so existing embeds keep their URLs. |
| Redis | **Postgres required, Redis optional, both adapters built** ([ADR 0002](./adr/0002-redis-optional.md)). CI runs the adapter tests in both modes. |
| Provider layer | **Vercel AI SDK 7 behind `ModelPort`** ([ADR 0003](./adr/0003-ai-sdk-provider-layer.md)). The hand-written OpenAI, Anthropic and Gemini stream parsers are deleted. |

`ai` 7 and `hono` 5 require Node 22. The repo's `engines` moves from `>=20` to `>=22.12`; Docker and CI already use Node 22. Node 20 reached end of life in April 2026. `ai` 7 also requires zod `>=3.25.76`, a minor bump inside zod 3.

## M3a: runtime core

### New packages and app

| Where | What |
|---|---|
| `packages/protocol` | Wire protocol v2 as zod schemas and TypeScript types: request bodies, responses, SSE event union, stable error codes. Imported by runtime, console and, in M3c, the widget. |
| `packages/llm` | `ModelPort` and the gateway. Builds AI SDK models from a credential (OpenAI, Anthropic, Gemini, xAI, any OpenAI-compatible base URL). Normalizes stream parts to `ModelEvent`, classifies failures into typed `ModelError`s, and runs the middleware chain. |
| `packages/runtime-core` | Agent runtime without HTTP: run state machine, context builder, tool executor (v1 webhook tools and client tools), event bus port with Postgres and Redis adapters, conversation and run repositories. Tested without a server. |
| `apps/runtime` | Hono on Node. Composition root via `@aivoy/container`, v2 routes, v1 compatibility routes, SSE writer, graceful drain. New `runtime` role in the Docker image and `aivoy dev`. |

### LLM gateway (`packages/llm`)

- `ModelEvent`: `text-delta`, `tool-call`, `usage`, `finish` with reason `stop | length | tool_calls | content_filter | error`. `ModelError` kinds: `rate_limited` (with `retryAfterMs`), `auth_failed`, `context_overflow`, `content_filtered`, `timeout`, `unavailable`, `bad_request`. Classified from AI SDK `APICallError` status codes and provider messages.
- The agent drives the tool loop itself: the gateway calls `streamText` for one step with tools declared without `execute`, so every tool call comes back to the runtime's executor.
- Middleware, in order: time-to-first-token and inter-token timeouts; retry with full jitter only before the first event is forwarded; circuit breaker per credential; OpenTelemetry span per call with GenAI attributes; usage and cost from the model registry.
- Fallback chains need `model.fallbacks` in the snapshot. The gateway accepts a chain now; the snapshot gains the field in M4 with the assistant editor changes.
- Model-family plugins replace the v1 engine's inline fixes: `tool-call-leak` (Llama models writing tool calls as text: suppress and retry) and `empty-reply` (retry once without tools, then a fixed fallback line). Enabled per model family in the registry, never in the agent core.
- Model registry: provider, context window, max output, prices per million tokens, capabilities and plugins for the models the console offers today. Unknown models get conservative defaults and no price.

### Data model (migration 0006)

| Table | Purpose |
|---|---|
| `conversations` | Server-side conversation: organization, environment, key, version it started on, `source` (`v2`, `v1`), anonymous session id (M3b links end users), `created_at`, `last_message_at`. |
| `messages` | Ordered turns: role, content parts (JSONB: text, tool calls, tool results), `run_id`, `seq`. |
| `runs` | One agent run per user message: status, version id, model, budgets used, usage totals, `error_code`, timestamps. |
| `run_steps` | Append-only event log per run: `seq` (the SSE event id), event type, payload. Resume replays from here. |

Indexes cover conversation history reads (`conversation_id, seq`), step replay (`run_id, seq`) and per-organization listing (`organization_id, created_at`). Monthly partitioning of `messages` and `run_steps` is deferred to M3b with retention, once the write pattern is measured. v1 adapter runs are stored with `source = 'v1'` and no messages, because v1 clients resend history every turn.

Rollback: drop the four tables. No existing table changes.

### Runs, events and resume

- `POST /v2/conversations/:id/messages` appends the user message, creates a run and returns SSE. The run executes detached from the HTTP request: a client disconnect does not stop it.
- Every state change and every streamed event is written to `run_steps` with a sequence number and published on the event bus (`LISTEN/NOTIFY` on Postgres, Redis Streams with Redis).
- `GET /v2/runs/:id/events` with `Last-Event-ID` replays missed steps from Postgres, then tails the bus. It works on any runtime instance.
- Text deltas are coalesced (at most every 50 ms or 256 characters) before they are persisted, so a long answer is tens of rows, not thousands.
- `POST /v2/runs/:id/cancel` publishes a cancel signal; the instance running it aborts the model call. `POST /v2/runs/:id/client-tool-results` resumes a run paused in `awaiting_client_tool`.
- Shutdown stops accepting runs, waits up to the drain timeout for in-flight runs, then marks the rest `failed` with `error_code = 'shutdown'`.

### Session auth in M3a

`POST /v2/session` exchanges a publishable key and allowed origin for a 15-minute session token (HS256, key derived from `AIVOY_MASTER_KEY` with HKDF, so no new required setting). The token binds organization, environment, key and session id. M3b adds identity JWTs, refresh, per-environment signing keys and rotation.

### v1 compatibility

- `apps/runtime` serves `POST /embed/v1/chat` (NDJSON) and `GET|POST /embed/v1/config` with the exact v1 request and chunk shapes, including `client_tool_call`, `tool_status` and `card`.
- The adapter turns a v1 request into a v2 run with inline history, then maps run events back to v1 chunks.
- The console's `/embed/v1/*` routes proxy to `AIVOY_RUNTIME_URL` (default `http://localhost:3040`), streaming the body through. The old in-console engine and provider code are deleted.
- A contract test replays recorded v1 requests against the adapter and compares chunk sequences.
- Two v1 behaviours change: provider error text is no longer sent to clients (stable codes and a generic message instead), and empty-origin keys keep v1 semantics until M3b.

### Monitoring

- Every run logs `run.completed` or `run.failed` with organization, version, model, duration, time to first token and `error_code`.
- Metrics (OpenTelemetry): runs by status, time to first token, run duration, model errors by kind, circuit breaker state, event bus lag, in-flight runs.
- `/api/health` on the runtime reports database, event bus and Redis (when configured). `aivoy doctor` reports the event bus mode and runtime reachability.
- Alert rules for these metrics ship as a Prometheus rules file in M3c with the k6 work; until then the PR's Monitoring line says so.

### Tasks

| # | Task | Done when |
|---|---|---|
| 1 | Node 22 engines, zod bump, `packages/protocol` | Schemas and types compile; round-trip tests pass |
| 2 | `packages/llm`: ModelPort, providers, events, errors, middleware, registry, plugins | Mock-model tests for each event, error kind, retry rule, timeout, breaker and plugin |
| 3 | Migration 0006 and schema | Applies on a v2 database, drift check clean |
| 4 | `packages/runtime-core`: state machine, context builder, tool executor, repositories | Unit and Postgres tests for runs, client-tool pause and resume, cancel, budgets |
| 5 | Event bus: Postgres and Redis adapters, shared test suite | Same suite passes on both; resume test replays then tails |
| 6 | `apps/runtime`: container, v2 routes, SSE, session token, drain | Route tests with Hono's test client; disconnect and resume test |
| 7 | v1 adapter and console proxy; delete the old engine | v1 contract test passes; playground works through the proxy |
| 8 | Docker role, compose service, `aivoy dev`, doctor, CI Redis service | Image runs `runtime`; CI green in both bus modes |
| 9 | Docs: README, DEPLOY, `.env.example`, this plan's as-built | Docs match the code |

## M3a as built

Where the build differs from the plan above, and why.

| Area | Plan | As built |
|---|---|---|
| Event bus | Redis Streams with Redis | Redis **pub/sub** with Redis, `LISTEN/NOTIFY` without. Bus messages are wake-ups only (`runId:seq`, `runId:cancel`); Postgres `run_steps` is the log in both modes, so a missed message costs at most one 2-second poll and nothing is lost. Streams would duplicate the log. |
| Run statuses | `building_context`, `model_call`, `tool_execution` states | `queued`, `running`, `awaiting_client_tool`, `completed`, `failed`, `cancelled`. Finer states add writes without a reader; `awaiting_confirmation` and `awaiting_approval` arrive with M4 and M6. |
| Concurrency | Not specified | One active run per conversation, enforced by the unique partial index `runs_conversation_active_idx`. A second message gets 409 and is not stored. |
| Empty reply | Gateway plugin | In the agent loop: the retry needs the turn's history and system prompt, which the gateway does not own. The tool-call leak guard stays a gateway plugin. |
| Usage | Per request | One `usage_events` row per finished turn. A v2 turn paused on a client tool is counted once, when it finishes. |
| v1 runs | Not stored | Stored in `runs` and `run_steps` with `source = 'v1'` and no `messages`. A v1 run that ends on a client tool is `completed` with `stop_reason = 'awaiting_client_tool'`, because the widget resends the history as a new request. |
| Session token | Binds organization, environment, key, session | Also binds the page origin; later requests must come from it. The key is re-checked on every request, so revoking a key ends its sessions at once. |
| Shutdown | Drain timeout | `AIVOY_RUNTIME_DRAIN_MS` (25 s). Runs still going are ended with `shutdown`; runs whose instance died are failed with `error_code = 'lost'` by a sweeper once they pass `AIVOY_RUN_MAX_MS` plus 60 s. |
| Dependencies | `ai` 7, `hono` 5, `ioredis`, `jose` | Also a workspace-wide pnpm override pinning `@opentelemetry/api` to 1.9.1. The OpenTelemetry SDK needs `<1.10`, and a second copy split metrics between two API instances and duplicated `drizzle-orm`. |
| Metrics | OpenTelemetry metrics | Instrumented through the OpenTelemetry API (`aivoy.runs`, `aivoy.run.first_token_ms`, `aivoy.run.duration_ms`, `aivoy.runs.in_flight`, `aivoy.runs.lost`, `aivoy.llm.*`). The process exports traces only; the metrics exporter and alert rules ship in M3c. Until then failures are visible as `run.failed`, `run.lost` and `llm.call_failed` log lines. |

v1 behaviour that changed, all inside the v1 chunk shapes:

- Provider and internal error text is replaced by a fixed message per error code, for example "The model provider rejected the configured API key."
- Invalid arguments on a client tool call go back to the model as a tool error, as for server tools, instead of an `error` chunk.
- A webhook failure reaches the model as `{ error }` rather than `{ error: { error } }`. The webhook request itself (payload fields and `X-Aivoy-Signature`) is unchanged and covered by a contract test.

## M3b: identity, rate limits, caching

### Decisions agreed for M3b

| Question | Decision |
|---|---|
| Identity JWT signing | **HS256 with a secret per environment.** aivoy generates the secret, shows it once and stores it envelope-encrypted like provider credentials. The JWT header's `kid` picks the key, so two keys can be active during a rotation. `@aivoy/server` mints tokens. |
| Empty allowed-origins list | **Server only.** A request that carries an `Origin` header is refused; a request without one (a backend calling the API) is allowed. The console and `doctor` flag such keys, because browser embeds on them stop working. |
| Partitioning | **Now.** `messages` and `run_steps` become monthly range-partitioned tables in migration 0007, with retention that drops whole partitions. |
| Where limits live | **Per key and per organization**, each falling back to an instance default from the environment. |

### Data model (migration 0007)

| Table or change | Purpose | Retention |
|---|---|---|
| `identity_signing_keys` | Per-environment HS256 secrets: `kid`, envelope-encrypted secret, `revoked_at`, `last_used_at`. At most two active per environment. | Kept until revoked; revoked keys are kept for the audit trail. |
| `end_users` | Identified end users: `external_id` (the JWT `sub`), email, name, attributes, first and last seen. Unique per environment. | Kept while the organization exists. Deletion on request is a later admin API. |
| `sessions` | Widget sessions: key, environment, end user, origin, `message_count`, absolute `expires_at`, `revoked_at`. Makes refresh, revocation and messages-per-session possible. | Deleted 7 days after `expires_at`. |
| `organization_limits` | Per-organization overrides: messages per minute, concurrent runs, monthly message cap, daily token budget. | Lives with the organization. |
| `publishable_keys` + 3 columns | Per-key overrides: `sessions_per_minute`, `messages_per_minute`, `messages_per_session`. | |
| `conversations.end_user_id` | Lets an identified user see their conversations from any session. | |
| `rate_limit_buckets` (unlogged) | Token buckets for the Postgres limiter. Unlogged: counters do not need crash safety and skip the WAL. | Rows idle for an hour are deleted. |
| `messages`, `run_steps` partitioned | Range-partitioned by month on `conversation_created_at` and `run_created_at`. Every row of one conversation or run lands in one partition, so `(conversation_id, seq)` and `(run_id, seq)` stay unique. A default partition catches rows outside the created ranges. | Partitions older than `AIVOY_CONVERSATION_RETENTION_DAYS` (90) and `AIVOY_RUN_STEPS_RETENTION_DAYS` (30) are dropped. Conversations and v1 runs past retention are deleted in batches. |

SQL functions `aivoy_ensure_partitions(table, months_ahead)` and `aivoy_drop_partitions_before(table, cutoff)` hold the partition logic. The migration and the runtime's maintenance job both call them. Maintenance runs every 10 minutes on one instance at a time (`pg_try_advisory_lock`).

The migration converts the M3a tables in place: rename, create partitioned, copy, drop the old table.

Rollback: drop the six new objects and three columns. Converting the partitioned tables back is a copy into plain tables; the M3a code reads both shapes.

### Identity and sessions

- `POST /v2/session { user?: identityJwt }`: creates a `sessions` row. A valid identity JWT upserts the end user and binds it to the session; the session token gains `uid`.
- Identity JWT: HS256, header `kid`, claims `sub` (required), `exp` (required, at most 24 hours ahead), `iat`, optional `email`, `name` and `attributes` (an object, at most 4 KB). Errors return `identity_invalid` without saying which check failed.
- `POST /v2/session/refresh`: takes the current token, accepted up to the session's absolute lifetime (`AIVOY_SESSION_MAX_HOURS`, 24) even after the 15-minute expiry. It may carry an identity JWT to attach a user to an anonymous session; the session's conversations are attached too. A session already bound to another user gets `identity_mismatch`.
- `GET /v2/conversations`: the end user's conversations across sessions, or the session's own when anonymous.
- Webhook tool calls gain `user: { id, email?, name?, attributes? }` when the session is identified. The field is additive; the signature scheme does not change.

### Rate limits

Token buckets: capacity is the per-minute limit, refilled evenly. Redis runs one Lua script per check; Postgres calls one plpgsql function, `aivoy_take_token`, which locks the bucket's row in the unlogged `rate_limit_buckets` table.

| Scope | Applies to | Default (env) | Override |
|---|---|---|---|
| IP | session creation and messages | 60/min (`AIVOY_LIMIT_IP_PER_MIN`) | none |
| Session | messages | 20/min (`AIVOY_LIMIT_SESSION_PER_MIN`) | none |
| Session total | messages per session | 200 (`AIVOY_LIMIT_MESSAGES_PER_SESSION`) | key |
| Key | sessions | 120/min (`AIVOY_LIMIT_KEY_SESSIONS_PER_MIN`) | key |
| Key | messages | 600/min (`AIVOY_LIMIT_KEY_PER_MIN`) | key |
| Organization | messages | 1200/min (`AIVOY_LIMIT_ORG_PER_MIN`) | organization |
| Organization | concurrent runs | 100 (`AIVOY_LIMIT_ORG_CONCURRENT_RUNS`) | organization |
| Key, organization | monthly messages, daily tokens | unlimited | key (existing columns), organization |

The client IP is the socket address, or the `X-Forwarded-For` entry `AIVOY_TRUST_PROXY` hops from the right. *(Added after M5b: most requests come through the console, so the console sends the visitor's address in `X-Aivoy-Client-Address`, signed with a key derived from the master key. A valid one wins. No single hop count is right for both routes, measured on Render: 3 straight to the runtime, 6 through the console.)* A rejection returns 429 `rate_limited` with `Retry-After` and is counted in `aivoy.ratelimit.rejected{scope}`. v1 requests get the IP, key and organization limits.

### Caches

| Cache | Key | Lifetime | Invalidated by |
|---|---|---|---|
| Key context (key, organization, environment, limits) | token and key id | 30 s | `key:<id>`, `org:<id>` |
| Active release | environment id | 30 s | `env:<id>` (publish, promote, rollback) |
| Snapshot | version id | LRU 200, no expiry | never (immutable) |
| Decrypted credential | credential id | 5 min | `cred:<id>` |
| Identity signing key | kid | 5 min | `ikey:<environment id>` |
| Monthly and daily usage totals | key and organization | 5 s | expiry only |

All caches are in-process. The console publishes invalidations on the same bus the runtime uses: `NOTIFY` on Postgres, `PUBLISH` on Redis. The bus moves from `runtime-core` into `packages/bus` so the console can publish without loading the agent runtime. A missed invalidation is bounded by the TTL.

### Monitoring

New metrics: `aivoy.ratelimit.rejected{scope}`, `aivoy.cache.hits` and `aivoy.cache.misses{cache}`, `aivoy.maintenance.runs{outcome}`, `aivoy.identity.rejected{reason}`, `aivoy.cache.invalidation_failed{type}` (console). Logs: `maintenance.failed` (error), `maintenance.default_partition_rows` (warn), `identity.rejected` (warn, with the reason), `cache.invalidation_failed` (warn, console). Alert rules ship with the metrics exporter in M3c.

### Tasks

1. `packages/bus`: move the bus, add invalidation messages and a publish-only client for the console.
2. Schema and migration 0007, with partition functions and the in-place conversion, tested on an M3a database with data.
3. Rate limiter with memory, Postgres and Redis adapters; limit resolution (key, organization, default).
4. Caches and invalidation in the runtime; console publishes on release, key, credential, limit and identity key changes.
5. Identity keys, end users, sessions, refresh and conversation listing in the runtime; webhook `user` field.
6. Console: identity keys under Keys, per-key limits on the key form, a Limits page for the organization, server-only key warnings.
7. Maintenance job: partitions, retention, expired sessions, idle buckets.
8. `@aivoy/server` (`packages/sdk-node`): `signIdentityToken`.
9. Docs, `.env.example`, doctor, CI.

## M3b as built

Built as planned, with these choices made along the way:

- **RBAC.** Identity keys and per-key limits use the existing `keys.manage`. Organization limits use a new `limits.manage` action; both are owner and admin.
- **Session ids.** A `sessions` row's id is a UUID; tokens, `conversations.session_id` and responses carry `ses_<uuid>`, the M3a format. M3a session tokens have no row, so they end at the next message or refresh.
- **Session cap response.** The per-session message cap returns 429 `budget_exceeded` (start a new session), not `rate_limited`, because waiting does not help.
- **Invalidation from the console.** Server actions publish after their service call commits. A failed publish is logged and counted, not thrown: the change is saved and caches expire on their TTL. Scripts and the CLI do not publish; their changes appear within the TTL.
- **Identity secret format.** `kid` is `ik_` plus 12 random characters; the secret is `isk_` plus 32 random bytes in base64url. The customer's JWT library signs with the secret string's UTF-8 bytes. The secret is sealed with the organization and `kid` as associated data, and `aivoy secrets rewrap` rewraps identity keys with credentials.
- **Doctor.** Warns about active keys with no allowed origins, which became server-to-server only.
- **Follower fix (M3a bug).** `followRun` used its one grace wait per follow, so a stream could end before `run.completed` when steps arrived after a quiet spell. The grace now resets whenever new steps arrive; `follow.test.ts` reproduces the old failure.

## M3c: v2 widget engine, metrics export, load test

### Decisions (agreed with the repo owner)

| Question | Decision |
|---|---|
| How the widget speaks v2 | **A new v2 engine** in `packages/aivoy/src/v2/`, built around server state: the server holds history, the widget streams run events, resumes with `Last-Event-ID` and posts client tool results. The v1 engine (browser-held history, NDJSON) stays as it is. The UI components and store are shared. |
| Default protocol | **v1 stays the default.** `data-protocol="v2"` on the loader, or `protocol: 'v2'` in `Aivoy.mount`, opts in. Existing embeds that load a new bundle do not change. |
| Identity in the widget | **A callback.** `Aivoy.mount({ getUserToken })` is called when a session starts or is renewed, so expired identity tokens are replaced. `Aivoy.identify()` attaches a visitor who signs in mid-chat; `Aivoy.logout()` drops the session. |
| Metrics export | **Prometheus and OTLP.** A `/metrics` endpoint on its own port (`AIVOY_METRICS_PORT`, off by default) and OTLP metrics push when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Alert rules ship as a Prometheus rules file with `promtool` unit tests. |
| Load test | **k6 script and CI smoke.** A mock model server, a seed script, a k6 script, a measured baseline report committed here, and a one-minute CI run whose thresholds fail the build on a regression. |

### What exists today

- `packages/aivoy/src/core/engine.ts` (`runTurn`) loops tool calls in the browser over a `ChatAdapter`; `adapters/proxy.ts` posts the whole history to `/embed/v1/chat` and reads NDJSON. `ConciergeProvider` wires it to a zustand store; `persistence.ts` keeps the thread in `localStorage`. The UI reads only the store plus `send`, `stop` and `clear`.
- `standalone.tsx` mounts the widget for script-tag installs; `public/embed/loader.js` reads `data-token`, `data-host`, `data-target`.
- `@aivoy/protocol` has the v2 schemas, `RunEvent` and `parseSse`, which throws on an unknown event type.
- Metrics are recorded through the OpenTelemetry API in runtime-core, llm and the console, but no `MeterProvider` is registered, so they go nowhere. `startTelemetry` sets up traces only.
- `packages/aivoy` has no tests.

### Widget v2 engine

- `v2/client.ts`: the protocol client. Starts a session (with the identity token from `getUserToken` when given), keeps `{ token, sessionId, expiresAt }` in `localStorage` per key, refreshes the token before it expires and on a 401, and starts a new session when refresh says the session ended. Streams SSE from `POST /messages` and `POST /client-tool-results`. On a dropped stream it reconnects to `GET /runs/:id/events` with `Last-Event-ID`, backing off 0.5, 1, 2 and 4 seconds, then reports the error.
- `v2/engine.ts`: drives the shared store. `hydrate()` restores the conversation id, loads it from the server and resumes an active run. `send(text)` shows the user message at once and folds run events into the assistant message. Client tool requests run through the existing `ToolRegistry` and post their results. `stop()` cancels the run on the server. `clear()` starts a new conversation. Errors show the server's message; a 429 says when to retry.
- `v2/map.ts`: server messages and run events to widget messages: text parts, tool chips, `ui` parts as cards.
- `ConciergeProvider` takes either `adapter` (v1, unchanged) or `cloud` (v2). The v1 path moves into a controller with no behaviour change.
- `@aivoy/protocol`: `parseSse(buffer, { lenient: true })` skips frames it does not recognise, so an older widget survives a newer server. The runtime and its tests keep the strict default.

### Metrics and alerts

- `startTelemetry` registers a `MeterProvider` with a Prometheus reader when `metricsPort` is set and an OTLP reader when `otlpEndpoint` is set; traces are unchanged. The runtime reads `AIVOY_METRICS_PORT`. The console exports by OTLP only (it often runs on serverless platforms).
- `deploy/prometheus/aivoy-alerts.yml`: runtime down, run failure rate, lost runs, slow first token, LLM failure rate and breaker openings, maintenance failing or not running, rate-limit rejections and identity rejections spiking, console cache invalidations failing. Each rule has a `promtool test rules` case that fires it and one that keeps it quiet.
- A contract test scrapes the real exporter and checks that every metric a rule uses exists under that name.

### Load test

- `loadtest/mock-llm.mjs`: an OpenAI-compatible streaming server with configurable latency and length, so the test measures aivoy, not a provider.
- `loadtest/seed.ts`: an organization, a credential pointing at the mock, a published assistant and a key with high limits; prints the key.
- `loadtest/k6/chat.js`: scenarios for session bootstrap and for a full message (session, conversation, message over SSE). Thresholds: session p95 under 150 ms, aivoy's own overhead to the first event p95 under 250 ms, errors under 1 percent.
- `packages/loadtest/run.sh` starts the mock, seeds, starts the built runtime with the abuse limits lifted, and runs k6 (or the `grafana/k6` image). Built instead of a compose profile: the seed needs the runtime's master key and the runtime needs load-test limits, which a script passes more simply than compose files.
- CI job `loadtest`: Postgres, migrate, seed, runtime, mock, then one minute of k6 with the thresholds.
- `docs/architecture/m3c-baseline.md`: numbers measured on the development machine, in Postgres and Redis modes, with the machine and settings.

### Monitoring

The alert rules are the monitoring for M3a and M3b. The rules file is tested by `promtool` in CI, and the contract test fails if a metric is renamed. The v2 widget reports failures through the `onEvent` `error` event, as v1 does.

### Tasks

1. `parseSse` lenient mode; v2 protocol client with session renewal and stream resume, tested against a fake fetch.
2. v2 engine and mapping, the provider's `cloud` mode, standalone `protocol`, `getUserToken`, `identify` and `logout`, loader `data-protocol`.
3. Metrics export in `startTelemetry`, `AIVOY_METRICS_PORT`, the exporter contract test.
4. Alert rules with promtool tests and a CI step.
5. Mock model, seed, k6 script, `run.sh`, CI smoke job.
6. Baseline measured and written up; README, DEPLOY.md, `.env.example`; e2e of the v2 widget in a browser against the runtime.

## M3c as built

Built as planned, with these differences and additions:

- **Console proxy for v2.** Script-tag installs point at the console, so `apps/cloud/app/embed/v2/[...path]` forwards to the runtime's `/v2/*` (refusing dot segments), and the embed preflight now allows `GET` and `Last-Event-ID`. The runtime exposes `X-Aivoy-Run-Id` to browsers.
- **Wire types in the widget.** `@aivoy/protocol` is private, so the widget bundles its code but keeps plain TypeScript copies of its types in `v2/wire.ts`; a compile-time test fails when they drift.
- **Instruments were never exporting.** The OpenTelemetry metrics API has no proxy provider: every instrument created at import time (all of them) was bound to the no-op provider for good. They now come from `lazyMeter` in `@aivoy/observability`, which follows the global provider.
- **Zeros at start (added after M5a).** Prometheus `increase()` misses a count whose first sample is already 1, so four alerts missed the first failure after a start, `AivoyMaintenanceFailing` needed one failure more, and `AivoyRunsStuckInFlight` could not fire on a runtime that never finished a run. The runtime and the console now report those counters as 0 once telemetry runs.
- **Load test runner.** `packages/loadtest/run.sh` replaces the planned compose profile (see Load test above).
- **Baseline.** [m3c-baseline.md](./m3c-baseline.md): no errors up to 50 sessions/s and 50 concurrent conversations on one runtime process; the Redis bus lowers aivoy's overhead at every load; one process tops out near one core.

## Out of scope for M3

Tool connectors, egress proxy and confirmations (M4). Knowledge and worker pipelines (M5). Rolling summaries of long conversations need the worker and land with it.
