#!/usr/bin/env bash
# Runs the k6 load test against a local runtime with the mock model.
#
#   DATABASE_URL=postgres://... AIVOY_MASTER_KEY=... packages/loadtest/run.sh
#
# Needs: a migrated database (use a throwaway one: the seed adds an
# organization each run), `pnpm build` done for apps/runtime, and k6 on PATH
# or Docker (grafana/k6 image). Extra env is passed to k6: DURATION,
# SESSION_RATE, MESSAGE_VUS, and the *_P95_MS thresholds. REDIS_URL switches
# the runtime's bus to Redis. K6_SUMMARY=path writes the k6 summary as JSON.
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${DATABASE_URL:?set DATABASE_URL to a migrated throwaway database}"
: "${AIVOY_MASTER_KEY:?set AIVOY_MASTER_KEY}"

RUNTIME_PORT="${RUNTIME_PORT:-3041}"
MOCK_PORT="${MOCK_LLM_PORT:-4011}"
export MOCK_LLM_TTFT_MS="${MOCK_LLM_TTFT_MS:-200}" MOCK_LLM_CHUNKS="${MOCK_LLM_CHUNKS:-20}" MOCK_LLM_CHUNK_MS="${MOCK_LLM_CHUNK_MS:-10}"
MODEL_TIME_MS=$((MOCK_LLM_TTFT_MS + (MOCK_LLM_CHUNKS - 1) * MOCK_LLM_CHUNK_MS))

for port in "$MOCK_PORT" "$RUNTIME_PORT"; do
  if curl -s -o /dev/null "http://127.0.0.1:$port/"; then echo "port $port is in use: stop what runs there, or set MOCK_LLM_PORT / RUNTIME_PORT"; exit 1; fi
done

# Background processes are plain `node` children with their output in log
# files, so cleanup stops them and none keeps this script's stdout open.
LOGS="${LOGS:-$(mktemp -d)}"
mkdir -p "$LOGS"
pids=""
cleanup() { for p in $pids; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; echo "logs in $LOGS"; }
trap cleanup EXIT
# One `exec`'d subshell, so $! is the node process itself.
(cd packages/loadtest && MOCK_LLM_PORT="$MOCK_PORT" exec node --import tsx src/mock-llm.ts) >"$LOGS/mock-llm.log" 2>&1 &
pids="$pids $!"

PK=$(cd packages/loadtest && node --import tsx src/seed.ts --mock-url "http://127.0.0.1:$MOCK_PORT/v1" 2>"$LOGS/seed.log" | tail -1 | sed -E 's/.*"publishableKey":"([^"]+)".*/\1/')
[ -n "$PK" ] || { echo "seed failed:"; cat "$LOGS/seed.log"; exit 1; }
echo "seeded key ${PK:0:12}..."

# One k6 machine is one IP: lift the abuse limits so they do not shape the result.
AIVOY_RUNTIME_PORT="$RUNTIME_PORT" LOG_LEVEL="${LOG_LEVEL:-warn}" \
AIVOY_LIMIT_IP_PER_MIN=1000000 AIVOY_LIMIT_KEY_PER_MIN=1000000 AIVOY_LIMIT_KEY_SESSIONS_PER_MIN=1000000 \
AIVOY_LIMIT_ORG_PER_MIN=1000000 AIVOY_LIMIT_ORG_CONCURRENT_RUNS=10000 \
  node apps/runtime/dist/runtime.mjs >"$LOGS/runtime.log" 2>&1 &
pids="$pids $!"

for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$RUNTIME_PORT/api/live" >/dev/null && curl -sf "http://127.0.0.1:$MOCK_PORT/stats" >/dev/null && break
  sleep 0.5
done
for p in $pids; do kill -0 "$p" 2>/dev/null || { echo "a background process exited:"; tail -20 "$LOGS"/*.log; exit 1; }; done
curl -sf "http://127.0.0.1:$RUNTIME_PORT/api/health" >/dev/null || { echo "runtime did not become healthy:"; tail -20 "$LOGS/runtime.log"; exit 1; }

# k6 settings as `-e NAME=value`. Plain strings, not arrays: macOS bash 3.2
# treats an empty array as unbound under `set -u`.
k6_env="-e PK=$PK -e MODEL_TIME_MS=$MODEL_TIME_MS"
for v in DURATION SESSION_RATE MESSAGE_VUS SESSION_P95_MS FIRST_BYTE_P95_MS OVERHEAD_P95_MS; do
  if [ -n "${!v:-}" ]; then k6_env="$k6_env -e $v=${!v}"; fi
done

if command -v k6 >/dev/null; then
  summary=""
  if [ -n "${K6_SUMMARY:-}" ]; then summary="--summary-export $K6_SUMMARY"; fi
  # shellcheck disable=SC2086
  k6 run $summary $k6_env -e "BASE_URL=http://127.0.0.1:$RUNTIME_PORT" packages/loadtest/k6/chat.js
else
  # Docker Desktop reaches the host as host.docker.internal; Linux uses the host network.
  host=127.0.0.1 net="--network host"
  if [ "$(uname)" = Darwin ]; then host=host.docker.internal net=""; fi
  out="$LOGS" summary=""
  if [ -n "${K6_SUMMARY:-}" ]; then out="$(cd "$(dirname "$K6_SUMMARY")" && pwd)" summary="--summary-export /out/$(basename "$K6_SUMMARY")"; fi
  # shellcheck disable=SC2086
  docker run --rm $net -v "$PWD/packages/loadtest/k6:/scripts:ro" -v "$out:/out" grafana/k6:0.57.0 run $summary $k6_env -e "BASE_URL=http://$host:$RUNTIME_PORT" /scripts/chat.js
fi
echo "mock served $(curl -s "http://127.0.0.1:$MOCK_PORT/stats")"
