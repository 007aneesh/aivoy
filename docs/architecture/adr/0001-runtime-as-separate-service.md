# ADR 0001: Run the chat runtime as a separate service

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-08 |
| Related | [v2 architecture §4, §14](../v2.md#4-system-overview) |

## Context

In v1 the chat hot path (`/embed/v1/chat`) is a Next.js route handler deployed with the dashboard on Vercel. Streams are long-lived (several LLM calls plus webhook calls of up to 15 s each), the route has no `maxDuration`, usage is written after the stream closes where serverless platforms may freeze the function, and the database pool is limited to one connection per instance. Scaling the chat path means scaling the dashboard, and the product cannot be self-hosted without Vercel-shaped assumptions.

v2 adds features that need a long-running process: per-tenant concurrency control and fair queueing, resumable SSE streams, paused runs, in-process caches with pub/sub invalidation, and graceful shutdown that drains in-flight runs.

## Options

1. **Keep the runtime in Next.js route handlers.** One deployable. Bound to the framework's request model and to serverless limits on most hosts. In-process caches and background work are unreliable.
2. **Separate Node service on Hono** (`apps/runtime`). Small, fast, Web-standard `Request`/`Response`, runs on Node, Bun or edge runtimes, easy SSE. One more deployable.
3. **Separate service on Fastify.** Mature plugin ecosystem. Node-only, heavier than Hono, less aligned with Web-standard handlers shared with the console.

## Decision (proposed)

Option 2. `apps/runtime` is a Hono service on Node. The console stays on Next.js and never serves the chat hot path.

## Consequences

- The runtime scales independently (HPA on CPU and active streams) and can be deployed without Vercel.
- One more process in local dev and deployment. Mitigated by the single Docker image with roles and `aivoy dev`.
- Shared code (config, db, protocol, core) lives in packages used by both apps.
- Console calls to runtime features (playground, eval runs) go through the runtime's API, not internal imports.
