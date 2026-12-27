'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
import * as svc from '@/lib/services';

const consoleOrigin = () => new URL(getContainer().config.app.publicUrl).origin;

async function preview(actor: svc.ServiceActor) {
  const { environmentId } = await svc.previewDraft(getContainer().db, actor, consoleOrigin());
  await invalidate({ type: 'env', id: environmentId });
  revalidatePath('/dashboard', 'layout');
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null);
const Description = z.object({ name: z.string().trim().min(1, 'Give your assistant a name').max(60), greeting: text(280), systemPrompt: text(4000) });

/** Step 2: saves the description and puts it in Development, ready to try. */
export async function describeAndPreview(fd: FormData): Promise<ActionResult> {
  return runAction('setup.describe', async () => {
    const { actor } = await requireSession();
    const fields = Description.parse({ name: fd.get('name'), greeting: fd.get('greeting') ?? '', systemPrompt: fd.get('systemPrompt') ?? '' });
    await svc.describeAssistant(getContainer().db, actor, fields);
    await preview(actor);
    return undefined;
  });
}

/** The Playground's button: puts the current draft in Development. */
export async function previewAction(): Promise<ActionResult> {
  return runAction('setup.preview', async () => {
    await preview((await requireSession()).actor);
    return undefined;
  });
}

/** Step 4: puts the tested version live and makes the site's key. */
export async function goLiveAction(fd: FormData): Promise<ActionResult> {
  return runAction('setup.go_live', async () => {
    const { actor } = await requireSession();
    const origins = svc.siteOrigins(z.string().max(300).parse(fd.get('site') ?? ''));
    const { environmentId } = await svc.goLive(getContainer().db, actor, origins, consoleOrigin());
    await invalidate({ type: 'env', id: environmentId });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
