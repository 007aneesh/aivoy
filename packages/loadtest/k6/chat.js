// k6 load test for the aivoy runtime's v2 API. Measures what aivoy adds on
// top of the model: the model is the mock server (src/mock-llm.ts), whose
// own time per answer is MODEL_TIME_MS.
//
//   k6 run -e BASE_URL=http://127.0.0.1:3040 -e PK=pk_load_... packages/loadtest/k6/chat.js
//
// Scenarios:
//   session  new sessions at SESSION_RATE per second (widget bootstrap)
//   message  MESSAGE_VUS visitors each: new session, new conversation, one
//            message streamed to its end over SSE
//
// The runtime under test needs high limits, or one k6 IP trips them:
// AIVOY_LIMIT_IP_PER_MIN, _KEY_PER_MIN, _KEY_SESSIONS_PER_MIN, _ORG_PER_MIN,
// _ORG_CONCURRENT_RUNS (see packages/loadtest/README.md).
import http from 'k6/http';
import { check } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3040').replace(/\/$/, '');
const PK = __ENV.PK;
const MODEL_TIME_MS = Number(__ENV.MODEL_TIME_MS || 390);
const DURATION = __ENV.DURATION || '1m';

const sessionMs = new Trend('aivoy_session_ms', true);
const firstByteMs = new Trend('aivoy_message_first_byte_ms', true);
const overheadMs = new Trend('aivoy_message_overhead_ms', true);
const failed = new Rate('aivoy_failed');

export const options = {
  scenarios: {
    session: {
      executor: 'constant-arrival-rate',
      exec: 'session',
      rate: Number(__ENV.SESSION_RATE || 20),
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 200,
    },
    message: {
      executor: 'constant-vus',
      exec: 'message',
      vus: Number(__ENV.MESSAGE_VUS || 20),
      duration: DURATION,
    },
  },
  thresholds: {
    // Widget bootstrap: key lookup, rate limit, session row, token.
    aivoy_session_ms: [`p(95)<${Number(__ENV.SESSION_P95_MS || 150)}`],
    // Accepting a message: auth, limits, run and message rows, first frame.
    aivoy_message_first_byte_ms: [`p(95)<${Number(__ENV.FIRST_BYTE_P95_MS || 250)}`],
    // Everything aivoy adds to a streamed answer beyond the model's own time.
    aivoy_message_overhead_ms: [`p(95)<${Number(__ENV.OVERHEAD_P95_MS || 250)}`],
    aivoy_failed: ['rate<0.01'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max', 'count'],
};

export function setup() {
  if (!PK) throw new Error('Set PK to a publishable key from `pnpm --filter @aivoy/loadtest seed`');
  const res = http.get(`${BASE_URL}/api/health`);
  if (res.status !== 200) throw new Error(`runtime not healthy at ${BASE_URL}: ${res.status} ${res.body}`);
}

const json = { 'Content-Type': 'application/json' };

function startSession() {
  const res = http.post(`${BASE_URL}/v2/session`, '{}', { headers: { ...json, Authorization: `Bearer ${PK}` }, tags: { name: 'session' } });
  const ok = check(res, { 'session 201': (r) => r.status === 201 });
  return { res, token: ok ? res.json('token') : null };
}

export function session() {
  const { res, token } = startSession();
  sessionMs.add(res.timings.duration);
  failed.add(!token);
}

/** The stream ended with run.completed and reason stop. Parsed, not matched: stored events are jsonb, which reorders keys. */
function completedWithStop(body) {
  if (typeof body !== 'string') return false;
  const frames = body.split('\n\n').filter((f) => f.includes('event: run.completed'));
  const data = frames.length ? frames[frames.length - 1].split('\n').find((l) => l.startsWith('data:')) : null;
  try {
    return !!data && JSON.parse(data.slice(5)).reason === 'stop';
  } catch (e) {
    return false;
  }
}

export function message() {
  const { token } = startSession();
  if (!token) return failed.add(true);
  const auth = { ...json, Authorization: `Bearer ${token}` };
  const convo = http.post(`${BASE_URL}/v2/conversations`, '{}', { headers: auth, tags: { name: 'conversation' } });
  if (!check(convo, { 'conversation 201': (r) => r.status === 201 })) return failed.add(true);

  const res = http.post(`${BASE_URL}/v2/conversations/${convo.json('id')}/messages`, JSON.stringify({ text: 'Hello from k6', clientTools: [] }), {
    headers: { ...auth, Accept: 'text/event-stream' },
    tags: { name: 'message' },
    timeout: '60s',
  });
  const ok = check(res, {
    'message 200': (r) => r.status === 200,
    'answer streamed': (r) => typeof r.body === 'string' && r.body.includes('word0'),
    'run completed': (r) => completedWithStop(r.body),
  });
  failed.add(!ok);
  if (!ok) return;
  firstByteMs.add(res.timings.waiting);
  overheadMs.add(Math.max(0, res.timings.duration - MODEL_TIME_MS));
}
