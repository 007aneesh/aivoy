# M3c load test baseline

Measured on 2026-12-21 with `packages/loadtest/run.sh` (k6 against the v2 API, mock model). These are the numbers to compare a later run with, not capacity promises: one runtime process on a laptop.

## Setup

- Apple M2, 8 cores, 8 GB. Postgres 16 (pgvector image) and Redis 7 in Docker Desktop (4 GB VM). Runtime: one Node 26 process from `apps/runtime/dist/runtime.mjs`, `LOG_LEVEL=warn`, abuse limits lifted.
- k6 0.57 in Docker, reaching the runtime through `host.docker.internal`, which adds a VM network hop to every request.
- Mock model: 200 ms to the first token, then 20 chunks 10 ms apart: 390 ms of model time per answer.
- Each case runs two scenarios for one minute at once: new sessions at N per second, and N visitors each starting a session, a conversation and one message streamed to its end, in a loop.

## Results

Latencies in milliseconds. "Overhead" is the full streamed answer minus the mock's 390 ms: everything aivoy adds. CPU and memory are the runtime process, sampled 35 s into the run.

| Bus | Sessions/s, visitors | Requests/s | Answers/s | Session p50 / p95 | First byte p50 / p95 | Overhead p50 / p95 / p99 | Errors | Runtime CPU / RSS |
|---|---|---|---|---|---|---|---|---|
| Postgres | 10/s, 10 | 72 | 20.9 | 6 / 46 | 19 / 62 | 59 / 173 / 334 | 0.00% | 41.7% / 152 MB |
| Postgres | 25/s, 25 | 167 | 47.8 | 9 / 98 | 29 / 111 | 79 / 314 / 494 | 0.00% | 82.3% / 217 MB |
| Postgres | 50/s, 50 | 276 | 75.9 | 38 / 141 | 88 / 184 | 192 / 463 / 554 | 0.00% | 106.6% / 379 MB |
| Redis | 10/s, 10 | 76 | 22.0 | 5 / 19 | 16 / 32 | 53 / 91 / 140 | 0.00% | 38.5% / 151 MB |
| Redis | 25/s, 25 | 197 | 57.7 | 3 / 15 | 9 / 33 | 28 / 81 / 163 | 0.00% | 60.9% / 239 MB |
| Redis | 50/s, 50 | 308 | 86.9 | 19 / 119 | 50 / 126 | 122 / 358 / 740 | 0.00% | 100.9% / 276 MB |

## Reading it

- No errors at any load: every answer streamed to its `run.completed`.
- One runtime process saturates one core at about 75 to 90 answers per second (CPU near 100 % at 50/50). Latency grows with CPU from there, so capacity comes from more runtime instances, which share nothing but Postgres and the bus.
- The Redis bus lowers aivoy's p95 overhead at every load: 173 to 91 ms at 10/10, 314 to 81 ms at 25/25, 463 to 358 ms at 50/50, where CPU dominates both. Not measured separately, but the likely cause: with Postgres every coalesced text write is followed by a \`NOTIFY\` and rate-limit buckets are database rows, and Redis takes both off the database. Prefer Redis once a deployment runs more than a few dozen concurrent conversations per instance.
- Session bootstrap stays under 150 ms p95 up to 50 new sessions per second on both buses.

## Thresholds

`k6/chat.js` fails a run when session p95 passes 150 ms, first byte p95 250 ms, overhead p95 250 ms, or errors 1 %. CI runs one minute at 10 sessions per second and 10 visitors on the Postgres bus, which this machine passes with room to spare (46, 62 and 173 ms). The 25 and 50 cases on Postgres cross the overhead threshold here: they are the measurement, not the gate.

## Reproducing

```bash
DATABASE_URL=postgres://.../aivoy_load AIVOY_MASTER_KEY=$(openssl rand -base64 32) \
  DURATION=1m SESSION_RATE=25 MESSAGE_VUS=25 [REDIS_URL=redis://...] packages/loadtest/run.sh
```

Keep the machine awake (`caffeinate -i` on macOS): a laptop that sleeps mid-run pauses the runtime and k6 records the gap as failures.
