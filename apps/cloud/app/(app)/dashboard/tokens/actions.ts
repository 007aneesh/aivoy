'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import * as svc from '@/lib/services';

const Schema = z.object({
  label: z.string().trim().min(1).max(60),
  environment: z.enum(['development', 'production']),
  allowedOrigins: z
    .string()
    .trim()
    .transform((s) =>
      s
        .split(/[\s,]+/)
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .refine((arr) => arr.every((o) => /^https?:\/\//.test(o)), {
      message: 'Each origin must include http:// or https://',
    }),
  monthlyCap: z
    .string()
    .trim()
    .transform((s) => (s === '' ? null : Number(s)))
    .refine((v) => v === null || (Number.isInteger(v) && v > 0), {
      message: 'Monthly cap must be a positive integer (or empty for unlimited)',
    }),
});

export async function createToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.create', async () => {
    const { actor } = await requireSession();
    const parsed = Schema.parse({
      label: formData.get('label'),
      environment: formData.get('environment') || 'production',
      allowedOrigins: formData.get('allowedOrigins'),
      monthlyCap: formData.get('monthlyCap'),
    });

    // Always allow the console's own origin so the Playground works without
    // the user having to remember to add it.
    const { db, config } = getContainer();
    const consoleOrigin = new URL(config.app.publicUrl).origin;
    const allowedOrigins = parsed.allowedOrigins.includes(consoleOrigin) ? parsed.allowedOrigins : [...parsed.allowedOrigins, consoleOrigin];

    await svc.createKey(db, actor, {
      label: parsed.label,
      environment: parsed.environment,
      allowedOrigins,
      monthlyMessageCap: parsed.monthlyCap,
    });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function revokeToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.revoke', async () => {
    const { actor } = await requireSession();
    await svc.revokeKey(getContainer().db, actor, z.string().uuid().parse(formData.get('id')));
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function deleteToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.delete', async () => {
    const { actor } = await requireSession();
    await svc.deleteKey(getContainer().db, actor, z.string().uuid().parse(formData.get('id')));
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
