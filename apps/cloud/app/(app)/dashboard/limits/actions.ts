'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
import * as svc from '@/lib/services';

const count = z
  .union([z.string(), z.null()])
  .transform((s) => (s === null || s.trim() === '' ? null : Number(s)))
  .refine((v) => v === null || (Number.isInteger(v) && v > 0), { message: 'Use a positive whole number, or leave it empty' });

const Schema = z.object({ messagesPerMinute: count, concurrentRuns: count, monthlyMessageCap: count, dailyTokenBudget: count });

export async function saveOrganizationLimits(fd: FormData): Promise<ActionResult> {
  return runAction('limits.update', async () => {
    const { actor } = await requireSession();
    const input = Schema.parse({
      messagesPerMinute: fd.get('messagesPerMinute'),
      concurrentRuns: fd.get('concurrentRuns'),
      monthlyMessageCap: fd.get('monthlyMessageCap'),
      dailyTokenBudget: fd.get('dailyTokenBudget'),
    });
    await svc.setOrganizationLimits(getContainer().db, actor, input);
    await invalidate({ type: 'org', id: actor.organizationId });
    revalidatePath('/dashboard/limits');
    return undefined;
  });
}
