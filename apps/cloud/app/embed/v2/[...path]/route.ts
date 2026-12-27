/**
 * Public chat API v2 (sessions, conversations, runs over SSE). Served by the
 * chat runtime at `/v2/*`; this route forwards to it so a script-tag install
 * needs only the console's origin. Paths and bodies are unchanged
 * (apps/runtime/src/routes/v2.ts).
 */
import { proxyToRuntime } from '@/lib/runtimeProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ path: string[] }> };

async function forward(req: Request, { params }: Params) {
  const { path } = await params;
  // `new URL` would resolve dot segments out of /v2; no v2 route has one.
  if (path.some((p) => p === '.' || p === '..')) return Response.json({ error: { code: 'not_found', message: 'Not found', retryable: false } }, { status: 404 });
  return proxyToRuntime(req, `/v2/${path.map(encodeURIComponent).join('/')}`);
}

export const GET = forward;
export const POST = forward;
export const OPTIONS = forward;
