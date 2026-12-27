import 'server-only';
import { ForbiddenError } from '@aivoy/core';
import { PermanentError } from '@aivoy/knowledge';
import { SecretsError } from '@aivoy/secrets';
import { ZodError } from 'zod';
import { getContainer } from '@/lib/container';
import { ServiceError } from '@/lib/services';

export type ActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

/**
 * Runs a server action body and turns expected failures into a message the
 * form can show. Next.js hides thrown messages in production, so actions
 * return errors instead of throwing them. Unexpected errors are logged and
 * reported generically.
 */
export async function runAction<T>(name: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    if (e instanceof ServiceError || e instanceof ForbiddenError || e instanceof PermanentError) return { ok: false, error: e.message };
    if (e instanceof ZodError) return { ok: false, error: e.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') };
    // redirect() and notFound() work by throwing; let them through.
    if (e && typeof e === 'object' && 'digest' in e && typeof (e as { digest?: unknown }).digest === 'string' && (e as { digest: string }).digest.startsWith('NEXT_')) throw e;
    getContainer().logger.error('console.action_failed', {
      action: name,
      error: e instanceof Error ? e.message : String(e),
      kind: e instanceof SecretsError ? `secrets.${e.code}` : (e as Error)?.name,
    });
    return { ok: false, error: 'Something went wrong. The error has been logged.' };
  }
}
