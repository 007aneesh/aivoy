/**
 * Public widget bootstrap (v1): name, greeting, suggested prompts, theme.
 * Served by the chat runtime since v2 M3a; this route forwards to it so
 * existing embeds keep their URL.
 */
import { proxyToRuntime } from '@/lib/runtimeProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function OPTIONS(req: Request) {
  return proxyToRuntime(req, '/embed/v1/config');
}

export function GET(req: Request) {
  return proxyToRuntime(req, '/embed/v1/config');
}
