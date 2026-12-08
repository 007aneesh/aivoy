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

The whole stack is open and self-hostable: a multi-tenant Next.js cloud, a published npm widget, and a thin Cloudflare Worker proxy.

## What it isn't

- **Not another LLM provider.** Bring your own OpenAI / Anthropic / Gemini / Grok / Groq key. We never mark up usage.
- **Not a chat-history backend.** Threads live in the visitor's browser by default (`sessionStorage`). Plug in remote persistence per-tenant if you need it.
- **Not a no-code automation tool.** Tools are real code on your servers. We just call them.

## Quickstart

```bash
pnpm install
pnpm aivoy init    # writes .env with a new master key; add your Clerk keys to it
pnpm aivoy dev     # starts Postgres, applies migrations, runs the console on :3030
```

No Clerk account yet? Set `AIVOY_AUTH_PROVIDER=dev` in `.env` and the console signs you in as a local user. Configuration refuses it in production.

`pnpm aivoy doctor` checks Node, configuration, the database, pgvector and migrations, and tells you what to fix.

Sign in → paste an LLM key → register a tool (start from a template) → publish to Development → generate a key → drop the snippet into any HTML file. End-to-end in five minutes.

## Architecture

```
                                   ┌─────────────────────────┐
                                   │  Customer's web app     │
                                   │  <script data-token=…>  │
                                   └──────────┬──────────────┘
                                              │  loader.js
                                              ▼
                          ┌─────────────────────────────────┐
                          │   aivoy.cloud (Next.js 15)      │
                          │   /embed/standalone.js          │  ← React+ReactDOM bundled
                          │   /embed/v1/config              │  ← per-tenant assistant config
                          │   /embed/v1/chat                │  ← NDJSON streaming
                          │   /dashboard                    │  ← Clerk-gated SaaS UI
                          └──────┬─────────────┬────────────┘
                                 │             │
                ┌────────────────┘             └────────────┐
                ▼                                           ▼
       ┌────────────────┐                       ┌──────────────────────┐
       │   LLM provider │                       │   Customer's API     │
       │  OpenAI / etc. │  ← BYO key            │  /aivoy/tools/:name  │  ← signed webhook
       └────────────────┘                       └──────────────────────┘
```

Per-request flow: visitor types → widget streams to `/embed/v1/chat` → aivoy decrypts the tenant's LLM credential, fetches tool definitions, opens an LLM stream → on tool calls aivoy POSTs an HMAC-signed payload to the customer's webhook → result is fed back to the LLM as a `tool` message → final text streams to the widget chunk-by-chunk.

## Highlights worth poking at

**Multi-LLM gateway behind one streaming interface.** Five providers (OpenAI, Anthropic, Gemini, Grok, Groq) implement a single `streamProvider()` contract returning `AsyncIterable<ProviderChunk>`. Tenants swap models without touching customer code; adding a sixth provider is ~80 lines.

**End-to-end credential isolation.** Each provider key is sealed with AES-256-GCM under its own data key, bound to its organization, and the data key is wrapped by the master key behind a `KeyProvider` interface. Keys are decrypted only on the chat hot path, in memory, for one request. Rotating the master key rewraps data keys online with `aivoy secrets rewrap`.

**Webhook tool router.** Turns the customer's existing REST API into LLM tools without them building anything new. Each call is HMAC-SHA256 signed (Stripe-style: `t={ts},v1={hex}`) with a 5-minute replay window and constant-time verification on the receiving side. The LLM's args are validated against the tool's JSON Schema before the webhook ever fires.

**Origin-pinned public tokens.** `pk_*` tokens are safe in browser source because every request validates the `Origin` header against a per-token allowlist. CORS, monthly message caps, and per-token usage accounting all hang off the same row.

**Card rendering in two flavors.**
- React consumers: `<Concierge cards={{ flightCard: ({ data }) => <FlightCard {...data} /> }} />`
- Vanilla sites: `window.aivoyCards = { flightCard: (data) => '<div>…</div>' }` set before the loader runs. The standalone bundle wraps each function as a React component via `useEffect` + ref, so non-React sites get full custom UI without adopting React.

**Tool-call de-duplication within a turn.** Some models re-emit the same `(name, args)` tool call across multiple LLM iterations even when the result is already in their context. The engine canonicalizes args via stable-stringify, caches the result for the turn, and short-circuits repeats — so the customer's webhook is never invoked twice for the same call.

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
| API | Next.js route handlers (Node runtime) | Same deploy as the dashboard; NDJSON streaming via Web `ReadableStream` |
| LLM providers | Hand-written streaming adapters over raw `fetch` (OpenAI-compatible, Anthropic, Gemini); Grok via the OpenAI-compatible adapter | No vendor SDKs; one provider-agnostic streaming contract |
| Crypto | Node `webcrypto` AES-256-GCM | No deps, compliant primitive |
| Widget | React 18 + tsup IIFE bundle | One file, ~230 KB pre-gzip, ships React+ReactDOM with the widget so the host site doesn't need React |
| Embed delivery | Cloudflare Worker proxy → Vercel | Worker dodges `*.vercel.app` WAF; Vercel hosts the cloud |
| Forms | Server actions + zod | No client-state library; HTML semantics + progressive enhancement |
| Streaming | NDJSON over fetch | Plays well with Vercel functions, no SSE quirks, debuggable in DevTools |

## Repository

```
aivoy/
├─ apps/
│  ├─ cloud/                Next.js console + public embed API (/embed/*)
│  │  ├─ app/embed/         widget endpoints: loader.js, standalone.js, v1/config, v1/chat
│  │  ├─ app/(app)/dashboard/  Clerk-gated workspace
│  │  ├─ lib/chat/          provider streams, webhook signing, engine
│  │  └─ instrumentation*.ts   boots the container at server start
│  └─ cli/                  `aivoy` CLI: init, dev, migrate, doctor
├─ packages/
│  ├─ aivoy/                embeddable widget (npm), standalone IIFE bundle
│  ├─ config/               typed config schema, .env loading, startup report
│  ├─ container/            composition root and service lifecycle
│  ├─ db/                   Drizzle schema, migrations (meta committed), database factory
│  └─ observability/        structured logger, OpenTelemetry setup
├─ deploy/docker/           image entrypoint (roles: console, migrate, doctor, cli)
├─ docs/architecture/       v2 design and ADRs
├─ Dockerfile               one image for every role
└─ docker-compose.yml       local Postgres (pgvector); `--profile app` runs the image
```

## Local development

### Prereqs
- Node 20+, pnpm 9+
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
pnpm aivoy dev             # Postgres + migrations + console + widget watch
pnpm aivoy migrate         # apply migrations (--status to list pending)
pnpm aivoy doctor          # diagnose configuration and dependencies
pnpm aivoy secrets rewrap  # rewrap credentials after a master-key rotation (--dry-run)
pnpm db:generate           # write a migration after editing packages/db/src/schema.ts
pnpm typecheck && pnpm test && pnpm build
```

Set `TEST_DATABASE_URL` to also run the database tests. Each run creates its own `aivoy_test_*` database.

### Working on the widget
`pnpm aivoy dev` runs `tsup --watch` for the widget. The console serves `packages/aivoy/dist/standalone.global.js` at `/embed/standalone.js` directly, so rebuilds show up on reload. Nothing is copied or committed.

### Health
- `GET /api/live`: the process is up.
- `GET /api/health`: readiness. 503 when a required dependency (the database) fails. Details go to the log, not the response.

## Deployment

Two supported paths, both in [DEPLOY.md](./DEPLOY.md):

- **Docker:** one image with roles (`console`, `migrate`, `doctor`). Runs anywhere containers run.
- **Vercel + Neon + Clerk:** `vercel.json` builds through Turborepo, so the widget bundle is rebuilt on every deploy.

## Roadmap

- [ ] End-user identity pass-through (signed user JWT to webhooks for tools that mutate user state)
- [ ] Tool result caching across turns (5-minute TTL keyed on stable args)
- [ ] Voice input via Whisper for the widget
- [ ] Anonymized eval harness (replay last 100 turns against a new model / system prompt before deploying)
- [ ] Chat handoff to human when the LLM signals low confidence

## License

[Apache License 2.0](./LICENSE). See [CONTRIBUTING.md](./CONTRIBUTING.md) to get involved and [SECURITY.md](./SECURITY.md) to report a vulnerability.
