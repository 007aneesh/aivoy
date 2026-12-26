// Checks the hosted beta from outside, the way a visitor reaches it.
//
//   node beta-monitor.mjs up      the site, the widget file and both health pages answer
//   node beta-monitor.mjs chat    a real question gets the right answer, with its source
//
// Each also checks that the other one's schedule still runs. A failed run fails the
// workflow, and GitHub emails the person who last changed the workflow's schedule.
//
// The beta's services are free and sleep after 15 minutes. Waking is allowed for, and
// the schedules are sparse so that checking does not use up the free hours.
import { pathToFileURL } from 'node:url';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

export function settings(env) {
  return {
    site: env.BETA_SITE ?? 'https://aivoy-beta.vercel.app',
    runtime: env.BETA_RUNTIME ?? 'https://aivoy-beta-runtime.onrender.com',
    key: env.BETA_KEY,
    // About the made-up document in the beta's "Beta test" collection.
    question: 'How many days do I have to return a mug?',
    expect: env.EXPECT || '37',
    /** How long a sleeping service may take before it counts as down. */
    wakeMs: 180_000,
    retryMs: 10_000,
    firstWordMs: 90_000,
    chatRetryMs: 60_000,
    github: env.GITHUB_API_URL ?? 'https://api.github.com',
    repo: env.GITHUB_REPOSITORY,
    githubToken: env.GITHUB_TOKEN,
  };
}

/** Waits for a 200 (and for `ok`, when given) until the service had time to wake up. */
export async function answers(name, url, s, ok = () => true) {
  const start = Date.now();
  let problem;
  do {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(60_000, s.wakeMs)) });
      const body = await res.text();
      if (res.status === 200 && ok(body)) return `${name}: ok after ${seconds(Date.now() - start)}`;
      problem = `status ${res.status}, ${body.slice(0, 200)}`;
    } catch (error) {
      problem = String(error.cause?.code ?? error);
    }
    await pause(s.retryMs);
  } while (Date.now() - start < s.wakeMs);
  throw new Error(`${name} is down (${url}): ${problem}`);
}

const healthy = (body) => {
  try {
    return JSON.parse(body).status === 'ok';
  } catch {
    return false;
  }
};

async function post(url, headers, body, timeoutMs) {
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).pathname} returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

/** One conversation through the public addresses that the widget uses. */
export async function chat(s) {
  const start = Date.now();
  const api = `${s.site}/embed/v2`;
  const headers = { 'Content-Type': 'application/json', Origin: s.site };
  const session = await post(`${api}/session`, { ...headers, Authorization: `Bearer ${s.key}` }, '{}', s.wakeMs);
  const auth = { ...headers, Authorization: `Bearer ${(await session.json()).token}` };
  const { id } = await (await post(`${api}/conversations`, auth, undefined, 60_000)).json();
  const res = await post(`${api}/conversations/${id}/messages`, { ...auth, Accept: 'text/event-stream' }, JSON.stringify({ text: s.question, clientTools: [] }), 120_000);

  let buffer = '';
  let answer = '';
  let firstWord = null;
  let sources = 0;
  let end = null;
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i; (i = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(i + 2)) {
      const data = buffer.slice(0, i).split('\n').find((line) => line.startsWith('data:'));
      if (!data) continue;
      const event = JSON.parse(data.slice(5));
      if (event.type === 'message.delta') {
        firstWord ??= Date.now() - start;
        answer += event.text;
      }
      if (event.type === 'citation') sources += 1;
      if (event.type === 'error' || event.type === 'run.completed') end ??= event;
    }
  }
  if (end?.type !== 'run.completed' || end.reason !== 'stop') throw new Error(`The answer did not finish: ${JSON.stringify(end)}`);
  if (!answer.includes(s.expect)) throw new Error(`Wrong answer, "${s.expect}" is missing: ${answer.slice(0, 300) || '(empty)'}`);
  if (!sources) throw new Error(`The answer names no source: ${answer.slice(0, 300)}`);
  if (firstWord > s.firstWordMs) throw new Error(`Too slow: the first word took ${seconds(firstWord)}`);
  return `chat: right answer with ${sources} source(s), first word after ${seconds(firstWord)}`;
}

/** A second try, because one busy moment at the model is not an outage. It is still shown on the run. */
export async function chatTwice(s) {
  if (!s.key) throw new Error('The repository secret AIVOY_BETA_KEY is missing');
  try {
    return await chat(s);
  } catch (error) {
    console.log(`::warning::The first try failed: ${String(error.message).replace(/\s+/g, ' ')}`);
    await pause(s.chatRetryMs);
    return chat(s);
  }
}

/** Fails when the other workflow is off or has not started on schedule for `maxHours`. */
export async function stillRuns(file, maxHours, s, now = Date.now()) {
  const get = async (path) => {
    const res = await fetch(`${s.github}/repos/${s.repo}/actions/workflows/${file}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${s.githubToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Could not check ${file}: GitHub returned ${res.status}`);
    return res.json();
  };
  const workflow = await get('');
  if (workflow.state !== 'active') throw new Error(`${file} is switched off (${workflow.state})`);
  const { workflow_runs: runs } = await get('/runs?event=schedule&per_page=1');
  // Before its first run, count from when the workflow was added.
  const hours = (now - Date.parse(runs[0]?.created_at ?? workflow.created_at)) / 3_600_000;
  if (hours > maxHours) throw new Error(`${file} has not run on schedule for ${hours.toFixed(0)} hours`);
  return `${file}: last started ${hours.toFixed(1)} hours ago`;
}

export function checks(mode, s) {
  if (mode === 'up') {
    return [
      answers('site', `${s.site}/`, s),
      answers('widget', `${s.site}/embed/loader.js`, s),
      answers('console health', `${s.site}/api/health`, s, healthy),
      answers('chat service health', `${s.runtime}/api/health`, s, healthy),
      stillRuns('beta-chat.yml', 30, s),
    ];
  }
  if (mode === 'chat') return [chatTwice(s), stillRuns('beta-uptime.yml', 12, s)];
  throw new Error(`Unknown mode "${mode}": use up or chat`);
}

/** Runs every check to the end, so that one failure does not hide another. Returns the exit code. */
export async function main(mode, s) {
  const results = await Promise.allSettled(checks(mode, s));
  for (const r of results) console.log(r.status === 'fulfilled' ? `ok    ${r.value}` : `::error::${String(r.reason.message ?? r.reason).replace(/\s+/g, ' ')}`);
  return results.some((r) => r.status === 'rejected') ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main(process.argv[2], settings(process.env));
