'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ROLES } from '@aivoy/core';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import * as svc from '@/lib/services';

const Role = z.enum(ROLES);

export async function changeRoleAction(fd: FormData): Promise<ActionResult> {
  return runAction('member.change_role', async () => {
    const { actor } = await requireSession();
    await svc.changeMember(getContainer().db, actor, z.string().uuid().parse(fd.get('userId')), Role.parse(fd.get('role')));
    revalidatePath('/dashboard/members');
    return undefined;
  });
}

export async function removeMemberAction(fd: FormData): Promise<ActionResult> {
  return runAction('member.remove', async () => {
    const { actor } = await requireSession();
    await svc.changeMember(getContainer().db, actor, z.string().uuid().parse(fd.get('userId')), null);
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

/** Creates an invite and returns its link once. */
export async function createInviteAction(fd: FormData): Promise<ActionResult<{ url: string; expiresAt: string }>> {
  return runAction('invite.create', async () => {
    const { actor } = await requireSession();
    const { db, config } = getContainer();
    const { token, expiresAt } = await svc.createInvite(db, actor, Role.parse(fd.get('role')));
    revalidatePath('/dashboard/members');
    return { url: new URL(`/invite/${token}`, config.app.publicUrl).toString(), expiresAt: expiresAt.toISOString() };
  });
}

export async function revokeInviteAction(fd: FormData): Promise<ActionResult> {
  return runAction('invite.revoke', async () => {
    const { actor } = await requireSession();
    await svc.revokeInvite(getContainer().db, actor, z.string().uuid().parse(fd.get('id')));
    revalidatePath('/dashboard/members');
    return undefined;
  });
}
