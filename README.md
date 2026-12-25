<div align="center">

# aivoy

**An AI concierge you embed with one `<script>` tag.**

Bring your own LLM, register your data sources as webhooks, paste a token. Aivoy handles streaming, tool calls, multi-tenancy, rate limits, and rendering — without you owning a chat backend.

[Documentation](./apps/cloud/app/docs/page.tsx) · [Deploy](./DEPLOY.md) · [v2 architecture](./docs/architecture/v2.md)

</div>

---

## What it is

```html
<script
  src="https://your-aivoy-host/embed/loader.js"
  data-token="pk_..."
  async
></script>
```

That single tag installs a streaming chat widget anywhere — Webflow, Next.js, Shopify themes, plain HTML. Tools you registered in the dashboard become live actions the assistant can take against your existing API.

To keep conversations on the server, so they survive reloads and follow a signed-in visitor to other devices, opt into protocol v2:

```html
<script>
  // Optional: identify signed-in visitors. Your server signs the token with @aivoy/server.
  window.aivoyGetUserToken = () => fetch('/api/aivoy-token').then((r) => (r.ok ? r.text() : null));
</script>
<script src="https://your-aivoy-host/embed/loader.js" data-token="pk_..." data-protocol="v2" async></script>
```

Call `window.Aivoy.identify()` after a visitor signs in and `window.Aivoy.logout()` when they sign out. React apps pass `cloud={{ client: new V2Client({ host, publishableKey, getUserToken }), storageKey }}` to `<Concierge>` instead of `adapter`.

The whole stack is open and self-hostable: a multi-tenant Next.js cloud, a published npm widget, and a thin Cloudflare Worker proxy.

## What it isn't

- **Not another LLM provider.** Bring your own OpenAI / Anthropic / Gemini / Grok / Groq key. We never mark up usage.
- **Not a chat-history backend.** Threads live in the visitor's browser by default (`sessionStorage`). Plug in remote persistence per-tenant if you need it.
- **Not a no-code automation tool.** Tools are real code on your servers. We just call them.

## Quickstart

```bash
pnpm install
pnpm aivoy init    # writes .env with a new master key; add your Clerk keys to it
pnpm aivoy dev     # starts Postgres, applies migrations, runs the console on :3030, the chat runtime on :3040 and the knowledge worker
```

No Clerk account yet? Set `AIVOY_AUTH_PROVIDER=dev` in `.env` and the console signs you in as a local user. Configuration refuses it in production.

`pnpm aivoy doctor` checks Node, configuration, the database, pgvector, migrations, the job queue, the event bus and the chat runtime, and tells you what to fix.

Sign in → paste an LLM key → register a tool (start from a template) → publish to Development → generate a key → drop the snippet into any HTML file. End-to-end in five minutes.

## Architecture

```
                         ┌─────────────────────────┐
                         │  Customer's web app     │
                         │  <script data-token=…>  │
                         └──────────┬──────────────┘
                                    │  loader.js, then chat
                                    ▼
        ┌───────────────────────────────────┐        ┌──────────────────────────────────┐
        │  console (Next.js 15)       :3030 │        │  runtime (Hono on Node)    :3040 │
        │  /dashboard   Clerk-gated UI      │  ───▶  │  /embed/v1/chat, /embed/v1/config│
        │  /embed/*.js  widget bundles      │ proxy  │  /v2/*  sessions, conversations, │
        │  /embed/v1,v2 chat to the runtime │        │         runs over SSE            │
        └──────────────┬────────────────────┘        └──────┬──────────────┬────────────┘
                       │                                     │              │
                       ▼                                     ▼              ▼
               ┌──────────────────┐               ┌────────────────┐  ┌──────────────────────┐
               │ Postgres         │ ◀──────────── │  LLM provider  │  │   Customer's API     │
               │ (+ Redis, opt.)  │  runs, steps, │  BYO key       │  │  /aivoy/tools/:name  │
               └──────────────────┘  event bus    └────────────────┘  └──────────────────────┘
```

Per-message flow: the widget streams from the runtime (directly for v2, through the console's `/embed/v1/*` proxy for v1 embeds). The runtime loads the published version for the key's environment, decrypts the LLM credential, and starts a **run** that executes detached from the request. Every event of the run is written to Postgres (`run_steps`) and announced on the event bus, so a client that drops its connection reconnects with `Last-Event-ID` on any runtime instance and misses nothing. Tool calls POST an HMAC-signed payload to the customer's webhook; browser tools pause the run until the widget sends their results. See [docs/architecture/v2.md](./docs/architecture/v2.md).

## Highlights worth poking at

**One LLM gateway for every provider.** OpenAI, Anthropic, Gemini, Grok and any OpenAI-compatible endpoint (Groq, vLLM, Ollama) sit behind one `ModelPort` built on the Vercel AI SDK ([ADR 0003](./docs/architecture/adr/0003-ai-sdk-provider-layer.md)). The gateway retries rate limits and outages with jitter only before any output reaches the user, honours `Retry-After`, falls back to another model, opens a circuit breaker per credential, times out stalled streams, and classifies every failure into a stable error code. Provider error text never reaches the widget.

**Runs that survive a dropped connection.** A run is a row with an append-only event log. Text is coalesced before it is written, so a long answer is tens of rows. Cancel, drain on deploy, wall-time limits and a sweeper for runs whose instance died are all covered by tests on Postgres and Redis.

**End-to-end credential isolation.** Each provider key is sealed with AES-256-GCM under its own data key, bound to its organization, and the data key is wrapped by the master key behind a `KeyProvider` interface. Keys are decrypted only on the chat hot path, in memory, for one request. Rotating the master key rewraps data keys online with `aivoy secrets rewrap`.

**Webhook tool router.** Turns the customer's existing REST API into LLM tools without them building anything new. Each call is HMAC-SHA256 signed (Stripe-style: `t={ts},v1={hex}`) with a 5-minute replay window and constant-time verification on the receiving side. The LLM's args are validated against the tool's JSON Schema before the webhook ever fires.

**Origin-pinned public tokens.** `pk_*` tokens are safe in browser source because every request validates the `Origin` header against a per-token allowlist. A key with an empty allowlist is server-to-server only. CORS, monthly message caps, and per-token usage accounting all hang off the same row.

**Identified visitors.** The customer's backend signs a short identity JWT with `@aivoy/server` (HS256, a per-environment key picked by `kid`, two active at once for rotation). The visitor's conversations then follow them across devices, and tool webhooks receive who they are. Anonymous visitors who sign in mid-chat keep their conversation.

**Rate limits that hold across instances.** Token buckets per address, chat session, key and organization, plus concurrent-run and monthly caps, in Redis (one Lua call) or Postgres (one locked row). Keys and organizations override instance defaults in the console. Hot reads (keys, releases, snapshots, decrypted credentials) are cached in each runtime and invalidated by the console over the event bus.

**A widget that resumes.** In protocol v2 the widget keeps no history of its own. It renews its 15-minute session token before it expires, reconnects a dropped stream from the last event it saw, and after a reload rejoins an answer still being written. Browser tools the model asks for run in the page and post their results back to the paused run.

**Knowledge ingestion.** Upload PDF, DOCX, HTML, Markdown, CSV or text files, crawl a website, or write text in the console. A worker splits them into passages by heading and embeds them with your own OpenAI, Gemini or compatible key. Re-syncs pay only for passages that changed, and a failed update leaves the old version in use. The crawler refuses private addresses.

**Answers with sources.** The assistant searches your documents by meaning and by keywords, merges both rankings, and answers from the best passages. Every citation is checked against the passages the model was given before a visitor sees it, and the widget links to the web page behind it. Choose per assistant whether to search before every answer or let the model decide. Search trouble never blocks a reply: it falls back to keywords, then to an answer that says it cannot look things up, and raises an alert ([plan](./docs/architecture/m5-plan.md)).

**Metrics, alerts and a load test.** The runtime serves Prometheus metrics (or pushes OTLP); 22 alert rules with `promtool` unit tests cover failures, lost runs, slow answers, model and credential errors, maintenance, abuse, knowledge ingestion and search. A k6 test against a mock model measures what aivoy adds to each answer and runs in CI ([baseline](./docs/architecture/m3c-baseline.md)).

**Partitioned history with retention.** Messages and run event logs are partitioned by month; a maintenance job under an advisory lock keeps partitions ahead and drops expired months whole.

**Card rendering in two flavors.**
- React consumers: `<Concierge cards={{ flightCard: ({ data }) => <FlightCard {...data} /> }} />`
- Vanilla sites: `window.aivoyCards = { flightCard: (data) => '<div>…</div>' }` set before the loader runs. The standalone bundle wraps each function as a React component via `useEffect` + ref, so non-React sites get full custom UI without adopting React.

**Tool-call de-duplication within a turn.** Some models re-emit the same `(name, args)` tool call across iterations even when the result is already in their context. The agent canonicalizes args, caches the result for the turn, and answers repeats from the cache, so the customer's webhook runs once per call.

**Organizations, roles and an audit log.** aivoy owns membership: owner, admin, editor, analyst and viewer, checked by one permission matrix in `@aivoy/core`. Invite links work once and expire after 7 days. Every change writes an append-only audit row in the same transaction. Clerk (or the local dev provider) only proves who you are.

**Draft, publish, promote, roll back.** Edits change a draft. Publishing saves it as an immutable version; Development and Production each point at one. Chat reads only the active version of its key's environment, so a half-finished edit never reaches customers and a rollback takes effect on the next message.

**Edge delivery via Cloudflare.** A small Worker fronts the embed assets and API ([`apps/cloud/cloudflare-worker.js`](./apps/cloud/cloudflare-worker.js)) so the widget and API are served from a custom domain on Cloudflare, while the origin runs on Vercel.

**Mobile-first embed UI.** Drawer pattern with backdrop, body-scroll lock, ESC-to-close, link-tap auto-close. Same component reused across the dashboard and docs nav.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Cloud app | Next.js 15 + App Router + RSC | Server actions for dashboard mutations, server components for sidebar data, edge for `/embed/loader.js` |
| Sign-in | Clerk, behind an `AuthProvider` port | Clerk proves identity; organizations, roles and invites live in aivoy's own tables |
| Database | Postgres on Neon | Branchable for preview deploys, cheap idle |
| ORM | Drizzle | Fast, typed, migration history that's actually readable |
| Chat runtime | Hono on Node 22 (`apps/runtime`) | Long-lived streams and detached runs, scaled apart from the console ([ADR 0001](./docs/architecture/adr/0001-runtime-as-separate-service.md)) |
| LLM providers | Vercel AI SDK 7 behind aivoy's `ModelPort` | Provider coverage without owning stream parsers; nothing outside `packages/llm` imports the SDK |
| Event bus | Postgres `LISTEN/NOTIFY`, or Redis pub/sub when `REDIS_URL` is set | Postgres is the only required dependency ([ADR 0002](./docs/architecture/adr/0002-redis-optional.md)) |
| Crypto | Node `webcrypto` AES-256-GCM | No deps, compliant primitive |
| Widget | React 18 + tsup IIFE bundle | One file, ~230 KB pre-gzip, ships React+ReactDOM with the widget so the host site doesn't need React |
| Embed delivery | Cloudflare Worker proxy → Vercel | Worker dodges `*.vercel.app` WAF; Vercel hosts the cloud |
| Forms | Server actions + zod | No client-state library; HTML semantics + progressive enhancement |
| Streaming | SSE with `Last-Event-ID` resume (v2); NDJSON over fetch (v1, unchanged) | v2 clients reconnect without losing events; v1 embeds keep working |

## Repository

```
aivoy/
├─ apps/
│  ├─ cloud/                Next.js console; serves the widget bundles
│  │  ├─ app/embed/         loader.js, standalone.js; v1/* and v2/* forward to the runtime
│  │  ├─ app/(app)/dashboard/  Clerk-gated workspace
│  │  └─ instrumentation*.ts   boots the container at server start
│  ├─ runtime/              chat runtime: v2 API, v1 compatibility routes, SSE, session tokens
│  ├─ worker/               background jobs: document ingestion, website crawls
│  └─ cli/                  `aivoy` CLI: init, dev, migrate, doctor
├─ packages/
│  ├─ aivoy/                embeddable widget (npm), standalone IIFE bundle
│  ├─ config/               typed config schema, .env loading, startup report
│  ├─ container/            composition root and service lifecycle
│  ├─ db/                   Drizzle schema, migrations (meta committed), database factory
│  ├─ llm/                  LLM gateway: providers, retries, fallbacks, breaker, model registry
│  ├─ loadtest/             k6 load test, mock model server, seed
│  ├─ observability/        structured logger, OpenTelemetry traces and metrics (Prometheus, OTLP)
│  ├─ protocol/             wire protocol v2: request, response and run event schemas
│  ├─ bus/                  event bus: Postgres LISTEN/NOTIFY or Redis pub/sub, run wake-ups and cache invalidations
│  ├─ knowledge/            parsers, chunking, crawler with its fetch guard, job queue, file storage, hybrid search
│  ├─ runtime-core/         agent loop, runs and their event log, identity, sessions, rate limits, caches, maintenance
│  ├─ sdk-node/             `@aivoy/server`: sign identity tokens on the customer's server
│  └─ secrets/              envelope encryption and master-key rotation
├─ deploy/docker/           image entrypoint (roles: console, runtime, worker, migrate, doctor, cli)
├─ deploy/prometheus/       alert rules, their tests, an example scrape config
├─ docs/architecture/       v2 design and ADRs
├─ Dockerfile               one image for every role
└─ docker-compose.yml       local Postgres (pgvector); `--profile app` runs the image, `--profile redis` adds Redis
```

## Local development

### Prereqs
- Node 22.12+, pnpm 9+
- Docker (or your own Postgres 16 with pgvector)

### Setup
```bash
pnpm install
pnpm aivoy init    # creates .env from .env.example with a fresh AIVOY_MASTER_KEY
# fill in NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY (free dev instance at clerk.com),
# or set AIVOY_AUTH_PROVIDER=dev to skip Clerk locally
pnpm aivoy dev
```

All configuration lives in the repo-root `.env` and is validated once at startup by `@aivoy/config`. A missing or invalid value stops the process with every problem listed. `apps/cloud/.env` is still read for compatibility and takes precedence.

### Commands
```bash
pnpm aivoy dev             # Postgres + migrations + console + chat runtime + worker + widget watch
pnpm aivoy migrate         # apply migrations (--status to list pending)
pnpm aivoy doctor          # diagnose configuration and dependencies
pnpm aivoy secrets rewrap  # rewrap credentials after a master-key rotation (--dry-run)
pnpm db:generate           # write a migration after editing packages/db/src/schema.ts
pnpm typecheck && pnpm test && pnpm build
```

Set `TEST_DATABASE_URL` to also run the database tests, and `TEST_REDIS_URL` for the Redis event bus tests. Each run creates its own `aivoy_test_*` database.

### Working on the widget
`pnpm aivoy dev` runs `tsup --watch` for the widget. The console serves `packages/aivoy/dist/standalone.global.js` at `/embed/standalone.js` directly, so rebuilds show up on reload. Nothing is copied or committed.

### Health
Both the console (:3030) and the runtime (:3040) serve:
- `GET /api/live`: the process is up.
- `GET /api/health`: readiness. 503 when a required dependency (the database, and for the runtime the event bus) fails. Details go to the log, not the response. The runtime also reports its event bus mode and runs in flight.

## Deployment

Two supported paths, both in [DEPLOY.md](./DEPLOY.md):

- **Docker:** one image with roles (`console`, `runtime`, `worker`, `migrate`, `doctor`). Runs anywhere containers run.
- **Vercel + Neon + Clerk:** the console on Vercel, plus the `runtime` and `worker` containers on any host that runs long-lived processes. Chat needs the runtime.

## Roadmap

The v2 milestones, and what each one adds against which kind of assistant, are in [docs/architecture/v2.md §22](./docs/architecture/v2.md#22-milestones): tools v2 and knowledge (RAG) next, then policy rules with human handoff, then conversational flows, more languages and WhatsApp.

## License

[Apache License 2.0](./LICENSE). See [CONTRIBUTING.md](./CONTRIBUTING.md) to get involved and [SECURITY.md](./SECURITY.md) to report a vulnerability.
