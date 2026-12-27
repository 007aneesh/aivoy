# ADR 0002: Postgres required, Redis optional

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-08 |
| Related | [v2 architecture §13, §14](../v2.md#13-caching) |

## Context

v2 needs caching, atomic rate-limit counters, a job queue, cross-instance cache invalidation and an event stream for resumable runs. Redis does all of these well. Requiring it adds a second stateful dependency for every self-hoster, including small single-node installs where Postgres alone is enough.

## Options

1. **Require Redis.** One code path per concern. Every install runs and operates Redis.
2. **Postgres only.** Simplest operations. Counters, queues and pub/sub on Postgres limit throughput at scale.
3. **Postgres required, Redis optional.** Each concern sits behind a port with a Postgres adapter and a Redis adapter. The config selects Redis when `redis.url` is set.

## Decision (proposed)

Option 3.

| Concern | Without Redis | With Redis |
|---|---|---|
| Cache (L2) | Unlogged Postgres table with TTL sweep | Redis |
| Rate limits and budgets | Postgres atomic upserts on windowed counters | Lua token bucket |
| Queue | pg-boss | BullMQ |
| Invalidation | `LISTEN/NOTIFY` | Pub/sub |
| Run event stream | `run_steps` + `LISTEN/NOTIFY` | `run_steps` + Redis pub/sub wake-ups (as built in M3a; see m3-plan.md) |

## Consequences

- Single-node installs need only Postgres with pgvector.
- Two adapters per concern to build and test. Integration tests run both modes in CI.
- `aivoy doctor` and the startup report show which mode is active.
- Load tests document the throughput at which Redis becomes recommended.
