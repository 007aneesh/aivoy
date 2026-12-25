# M3 implementation plan: runtime and protocol v2

| | |
|---|---|
| Status | M3a built (see [As built](#m3a-as-built)); M3b and M3c planned |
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

## M3b: identity, rate limits, caching (outline)

Identity JWTs signed by customers with per-environment keys (`identity_signing_keys`, `kid`, rotation), session refresh, `end_users` and `sessions`. Token buckets per IP, session, key and organization, plus concurrent run limits, on Postgres and Redis. L1 snapshot cache by version id, L1/L2 key-resolution cache with release invalidation, decrypted-credential cache. Empty origin lists stop meaning "any origin". Partitioning and retention for runtime tables.

## M3c: v2 client and load test (outline)

A v2 client in `packages/aivoy` that uses sessions, conversations and SSE resume, while v1 mode stays the default for existing installs. A k6 script for session bootstrap and message overhead with a mock model server, a baseline report, and alert rules.

## Out of scope for M3

Tool connectors, egress proxy and confirmations (M4). Knowledge and worker pipelines (M5). Rolling summaries of long conversations need the worker and land with it.
