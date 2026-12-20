/**
 * Public chat endpoint (v1). Served by the chat runtime since v2 M3a; this
 * route forwards to it so existing embeds keep their URL. The request and
 * NDJSON chunk shapes are unchanged (apps/runtime/src/routes/v1.ts).
 */
import { proxyToRuntime } from '@/lib/runtimeProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function OPTIONS(req: Request) {
  return proxyToRuntime(req, '/embed/v1/chat');
}

export function POST(req: Request) {
  return proxyToRuntime(req, '/embed/v1/chat');
}
