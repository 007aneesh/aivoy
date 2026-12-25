/**
 * An OpenAI-compatible Chat Completions server for load tests. It streams a
 * fixed answer with a set delay, so a load test measures aivoy and not a
 * model provider. Point a credential's base URL at `http://<host>:<port>/v1`.
 *
 *   MOCK_LLM_PORT=4010        port
 *   MOCK_LLM_TTFT_MS=200      delay before the first token
 *   MOCK_LLM_CHUNKS=20        text chunks per answer
 *   MOCK_LLM_CHUNK_MS=10      delay between chunks
 *
 * `GET /stats` returns how many requests it served, for checking a run.
 */
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export interface MockLlmOptions {
  ttftMs: number;
  chunks: number;
  chunkMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Time the mock itself spends on one answer: what a load test subtracts to get aivoy's overhead. */
export function modelTimeMs(o: MockLlmOptions): number {
  return o.ttftMs + Math.max(0, o.chunks - 1) * o.chunkMs;
}

export function createMockLlm(opts: MockLlmOptions): Server {
  let served = 0;
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ served }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.on('end', async () => {
      served++;
      const chunk = (delta: object, finish: string | null = null, usage?: object) =>
        res.write(
          `data: ${JSON.stringify({ id: 'chatcmpl-load', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`,
        );
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      await sleep(opts.ttftMs);
      chunk({ role: 'assistant', content: '' });
      for (let i = 0; i < opts.chunks; i++) {
        if (res.destroyed) return;
        if (i > 0) await sleep(opts.chunkMs);
        chunk({ content: `word${i} ` });
      }
      chunk({}, 'stop');
      chunk({}, null, { prompt_tokens: 50, completion_tokens: opts.chunks, total_tokens: 50 + opts.chunks });
      res.end('data: [DONE]\n\n');
    });
  });
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): MockLlmOptions & { port: number } {
  const n = (key: string, fallback: number) => (env[key] ? Number(env[key]) : fallback);
  return { port: n('MOCK_LLM_PORT', 4010), ttftMs: n('MOCK_LLM_TTFT_MS', 200), chunks: n('MOCK_LLM_CHUNKS', 20), chunkMs: n('MOCK_LLM_CHUNK_MS', 10) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const o = optionsFromEnv();
  createMockLlm(o).listen(o.port, '0.0.0.0', () => {
    console.log(`mock llm on :${o.port}/v1, ${modelTimeMs(o)} ms per answer (${o.ttftMs} ms to first token, ${o.chunks} chunks every ${o.chunkMs} ms)`);
  });
}
