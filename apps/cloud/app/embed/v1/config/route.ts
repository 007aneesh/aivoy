/**
 * Public widget bootstrap (v1): name, greeting, suggested prompts, theme.
 * The console answers this itself, so the chat button shows while the
 * runtime is still starting. Same rules and body as the runtime's route
 * (apps/runtime/src/routes/v1.ts). The middleware answers the preflight.
 */
import { loadChatContext, parseBearer, publicConfig, resolveKey, RuntimeError } from '@aivoy/runtime-core';
import { getContainer } from '@/lib/container';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const { db, keys, logger } = getContainer();
  const origin = req.headers.get('origin');
  const headers = { 'Access-Control-Allow-Origin': origin ?? '*', Vary: 'Origin' };
  try {
    const key = await resolveKey(db, parseBearer(req.headers.get('authorization')), origin);
    // The credential is not decrypted: this route never calls a model.
    const ctx = await loadChatContext(db, keys, key, { decrypt: false });
    return Response.json(publicConfig(ctx), { headers: { ...headers, 'Cache-Control': 'no-cache' } });
  } catch (error) {
    if (error instanceof RuntimeError) return Response.json({ error: error.message }, { status: error.status, headers });
    logger.error('embed.config_failed', { error });
    return Response.json({ error: 'Internal error' }, { status: 500, headers });
  }
}
