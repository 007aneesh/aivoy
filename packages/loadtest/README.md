# Load test

k6 against the chat runtime's v2 API, with a mock model so the numbers are
aivoy's and not a provider's.

```bash
# A throwaway database: the seed adds an organization on every run.
createdb aivoy_load && DATABASE_URL=postgres://localhost/aivoy_load pnpm aivoy migrate
pnpm turbo run build --filter=@aivoy/runtime

DATABASE_URL=postgres://localhost/aivoy_load AIVOY_MASTER_KEY=$(openssl rand -base64 32) \
  DURATION=1m SESSION_RATE=25 MESSAGE_VUS=25 packages/loadtest/run.sh
```

`run.sh` starts the mock model (`src/mock-llm.ts`), seeds a server-only key
whose credential points at it (`src/seed.ts`), starts the built runtime with
the abuse limits lifted (one k6 machine is one IP), runs `k6/chat.js` with
k6 or, without it, the `grafana/k6` image, and stops everything.

| Variable | Default | Meaning |
|---|---|---|
| `DURATION` | `1m` | Length of each scenario |
| `SESSION_RATE` | 20 | New sessions per second (widget bootstrap) |
| `MESSAGE_VUS` | 20 | Visitors each starting a session, a conversation and one message, in a loop |
| `MOCK_LLM_TTFT_MS`, `MOCK_LLM_CHUNKS`, `MOCK_LLM_CHUNK_MS` | 200, 20, 10 | The mock's answer: 390 ms of model time |
| `SESSION_P95_MS`, `FIRST_BYTE_P95_MS`, `OVERHEAD_P95_MS` | 150, 250, 250 | Thresholds; k6 exits non-zero past them |
| `REDIS_URL` | unset | Run the runtime with the Redis bus |
| `K6_SUMMARY` | unset | Write k6's summary JSON here |
| `LOGS` | a temp dir | Where the mock, seed and runtime logs go |

What it measures:

- `aivoy_session_ms`: `POST /v2/session`.
- `aivoy_message_first_byte_ms`: from sending a message to the first byte of
  its stream: authentication, limits, the run and message rows.
- `aivoy_message_overhead_ms`: the full streamed answer minus the mock's
  own 390 ms. Everything aivoy adds: the above plus writing and relaying
  every event.

The latest numbers are in
[docs/architecture/m3c-baseline.md](../../docs/architecture/m3c-baseline.md).
CI runs one minute at 10 sessions per second and 10 visitors on every pull
request.
