'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
import * as svc from '@/lib/services';

const Environment = z.enum(['development', 'production']);

export async function publishAction(fd: FormData): Promise<ActionResult<{ version: number }>> {
  return runAction('release.publish', async () => {
    const { actor } = await requireSession();
    const environment = Environment.parse(fd.get('environment'));
    const note = z.string().max(280).optional().parse(fd.get('note') ?? undefined);
    const { version, environmentId } = await svc.publish(getContainer().db, actor, environment, note);
    await invalidate({ type: 'env', id: environmentId });
    revalidatePath('/dashboard', 'layout');
    return { version };
  });
}

export async function promoteAction(): Promise<ActionResult> {
  return runAction('release.promote', async () => {
    const { actor } = await requireSession();
    const { environmentId } = await svc.promote(getContainer().db, actor);
    await invalidate({ type: 'env', id: environmentId });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function rollbackAction(fd: FormData): Promise<ActionResult> {
  return runAction('release.rollback', async () => {
    const { actor } = await requireSession();
    const environment = Environment.parse(fd.get('environment'));
    const versionId = z.string().uuid().parse(fd.get('versionId'));
    const { environmentId } = await svc.rollback(getContainer().db, actor, environment, versionId);
    await invalidate({ type: 'env', id: environmentId });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
