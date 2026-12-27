'use server';

import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { ACTIVE_ORG_COOKIE, requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
import * as svc from '@/lib/services';

async function setActiveOrg(id: string) {
  (await cookies()).set(ACTIVE_ORG_COOKIE, id, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  });
}

/** Switches the active organization. Only organizations the user belongs to are accepted. */
export async function switchOrganization(organizationId: string): Promise<ActionResult> {
  return runAction('organization.switch', async () => {
    const id = z.string().uuid().parse(organizationId);
    const { organizations } = await requireSession();
    if (!organizations.some((o) => o.id === id)) throw new svc.ServiceError('You are not a member of that organization.', 404);
    await setActiveOrg(id);
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function createOrganizationAction(fd: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction('organization.create', async () => {
    const { user, actor } = await requireSession();
    const name = z.string().trim().min(1).max(80).parse(fd.get('name'));
    const { db, keys } = getContainer();
    const org = await svc.createOrganization(db, keys, { name, ownerUserId: user.id, ownerLabel: actor.label });
    await setActiveOrg(org.id);
    revalidatePath('/dashboard', 'layout');
    return { id: org.id };
  });
}

export async function renameOrganizationAction(fd: FormData): Promise<ActionResult> {
  return runAction('organization.rename', async () => {
    const { actor } = await requireSession();
    await svc.renameOrganization(getContainer().db, actor, String(fd.get('name') ?? ''));
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function rotateWebhookSigningSecret(): Promise<ActionResult<{ secret: string }>> {
  return runAction('webhook_secret.rotate', async () => {
    const { actor } = await requireSession();
    const { db, keys } = getContainer();
    const secret = await svc.rotateWebhookSecret(db, keys, actor);
    await invalidate({ type: 'org', id: actor.organizationId });
    revalidatePath('/dashboard/tools');
    return { secret };
  });
}

export async function revealWebhookSigningSecret(): Promise<ActionResult<{ secret: string }>> {
  return runAction('webhook_secret.reveal', async () => {
    const { actor } = await requireSession();
    const { db, keys } = getContainer();
    return { secret: await svc.revealWebhookSecret(db, keys, actor) };
  });
}

/** Accepts an invite and makes its organization active. */
export async function acceptInviteAction(token: string): Promise<ActionResult<{ organizationId: string }>> {
  return runAction('invite.accept', async () => {
    const { user, actor } = await requireSession();
    const organizationId = await svc.acceptInvite(getContainer().db, { id: user.id, label: actor.label }, token, { ip: actor.ip, userAgent: actor.userAgent });
    await setActiveOrg(organizationId);
    revalidatePath('/dashboard', 'layout');
    return { organizationId };
  });
}
