// node --test .github/scripts/beta-monitor.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { main, settings } from './beta-monitor.mjs';

const NOW = Date.now();
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const good = [
  { type: 'message.delta', text: 'You have 3' },
  { type: 'message.delta', text: '7 days.' },
  { type: 'citation', title: 'Refund policy' },
  { type: 'run.completed', reason: 'stop' },
];

// One fake server plays the site, the chat service and GitHub.
let server;
let base;
let fake;
let lines;
const log = console.log;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    fake.seen.push({ path: req.url, headers: req.headers, body });
    const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (fake.down[req.url] > 0) {
      fake.down[req.url] -= 1;
      return json(503, { error: 'down' });
    }
    if (req.url === '/' || req.url === '/embed/loader.js') return res.end('hello');
    if (req.url === '/api/health') return json(200, { status: fake.health });
    if (req.url === '/embed/v2/session') return req.headers.authorization === 'Bearer pk' ? json(201, { token: 'visitor' }) : json(401, {});
    if (req.url === '/embed/v2/conversations') return json(201, { id: 'c1' });
    if (req.url === '/embed/v2/conversations/c1/messages') {
      const events = fake.answers.length > 1 ? fake.answers.shift() : fake.answers[0];
      return res.end(events.map((e) => `id: 1\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    }
    if (req.url.includes('/runs?event=schedule')) return json(200, { workflow_runs: fake.lastRun ? [{ created_at: fake.lastRun }] : [] });
    if (req.url.startsWith('/repos/me/aivoy/actions/workflows/')) return json(200, { state: fake.state, created_at: fake.added });
    return json(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log = (line) => lines.push(line);
});
after(() => {
  console.log = log;
  server.close();
});
beforeEach(() => {
  lines = [];
  fake = { seen: [], down: {}, health: 'ok', answers: [good], state: 'active', added: ago(500), lastRun: ago(2) };
});

const run = (mode, over = {}) => main(mode, {
  ...settings({ BETA_SITE: base, BETA_RUNTIME: base, BETA_KEY: 'pk', GITHUB_API_URL: base, GITHUB_REPOSITORY: 'me/aivoy', GITHUB_TOKEN: 't' }),
  wakeMs: 300, retryMs: 20, chatRetryMs: 5, ...over,
});
const errors = () => lines.filter((l) => l.startsWith('::error::')).join('\n');

test('passes when everything answers', async () => {
  assert.equal(await run('up'), 0, lines.join('\n'));
  assert.equal(await run('chat'), 0, lines.join('\n'));
  const message = fake.seen.find((r) => r.path.endsWith('/messages'));
  assert.equal(message.headers.authorization, 'Bearer visitor');
  assert.equal(message.headers.origin, base);
  assert.match(message.body, /return a mug/);
});

test('waits for a service that is waking up', async () => {
  fake.down['/api/health'] = 3;
  assert.equal(await run('up'), 0, lines.join('\n'));
});

test('fails when a page stays down, and still reports the others', async () => {
  fake.down['/embed/loader.js'] = Infinity;
  assert.equal(await run('up'), 1);
  assert.match(errors(), /widget is down .*503/);
  assert.equal(lines.filter((l) => l.startsWith('ok')).length, 4);
});

test('fails when a health page answers but reports a problem', async () => {
  fake.health = 'fail';
  assert.equal(await run('up'), 1);
  assert.match(errors(), /console health is down/);
  assert.match(errors(), /chat service health is down/);
});

test('fails when nothing listens', async () => {
  assert.equal(await run('up', { runtime: 'http://127.0.0.1:1' }), 1);
  assert.match(errors(), /chat service health is down/);
});

for (const [name, events, message] of [
  ['the answer is wrong', [{ type: 'message.delta', text: 'You have 14 days.' }, ...good.slice(2)], /Wrong answer/],
  ['the answer is empty', [{ type: 'run.completed', reason: 'stop' }], /Wrong answer.*\(empty\)/],
  ['the model fails', [{ type: 'error', code: 'rate_limited' }, { type: 'run.completed', reason: 'error' }], /did not finish.*rate_limited/],
  ['the stream breaks off', good.slice(0, 2), /did not finish: null/],
  ['no source is named', good.filter((e) => e.type !== 'citation'), /names no source/],
]) {
  test(`fails when ${name}`, async () => {
    fake.answers = [events];
    assert.equal(await run('chat'), 1);
    assert.match(errors(), message);
  });
}

test('fails when the first word is too slow', async () => {
  assert.equal(await run('chat', { firstWordMs: -1 }), 1);
  assert.match(errors(), /Too slow/);
});

test('one bad answer is a warning, not an alert', async () => {
  fake.answers = [[{ type: 'run.completed', reason: 'error' }], good];
  assert.equal(await run('chat'), 0, lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('::warning::')));
});

test('fails when the key is missing or refused, without printing it', async () => {
  assert.equal(await run('chat', { key: '' }), 1);
  assert.match(errors(), /AIVOY_BETA_KEY is missing/);
  assert.equal(await run('chat', { key: 'secret-value' }), 1);
  assert.match(errors(), /session returned 401/);
  assert.doesNotMatch(lines.join('\n'), /secret-value/);
});

test('each check notices when the other stopped running', async () => {
  fake.lastRun = ago(31);
  assert.equal(await run('up'), 1);
  assert.match(errors(), /beta-chat\.yml has not run on schedule for 31 hours/);
  assert.equal(await run('chat'), 1);
  assert.match(errors(), /beta-uptime\.yml has not run/);
  fake.lastRun = ago(1);
  fake.state = 'disabled_inactivity';
  assert.equal(await run('up'), 1);
  assert.match(errors(), /switched off \(disabled_inactivity\)/);
});

test('a workflow that was just added gets time for its first run', async () => {
  fake.lastRun = null;
  fake.added = ago(1);
  assert.equal(await run('up'), 0, lines.join('\n'));
  fake.added = ago(31);
  assert.equal(await run('up'), 1);
});
