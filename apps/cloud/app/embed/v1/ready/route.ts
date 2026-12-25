/**
 * Tells the widget whether chat can answer now, and wakes the runtime when
 * it sleeps. Public and without a key: it says only up or not. The widget
 * asks before it sends, so a message is never sent twice.
 */
import { runtimeReady } from '@/lib/runtimeReady';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return Response.json({ ready: await runtimeReady() }, { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
}
