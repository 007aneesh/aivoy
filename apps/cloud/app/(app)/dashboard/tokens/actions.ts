'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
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
  /** Server-to-server keys have no origins, and so cannot be used from a browser. */
  serverOnly: z.boolean(),
});

/** An optional positive whole number from a form field: empty means none. */
function optionalCount(label: string) {
  return z
    .union([z.string(), z.null()])
    .transform((s) => (s === null || s.trim() === '' ? null : Number(s)))
    .refine((v) => v === null || (Number.isInteger(v) && v > 0), { message: `${label} must be a positive whole number, or empty` });
}

const LimitsSchema = z.object({
  sessionsPerMinute: optionalCount('Sessions per minute'),
  messagesPerMinute: optionalCount('Messages per minute'),
  messagesPerSession: optionalCount('Messages per session'),
  monthlyMessageCap: optionalCount('Monthly cap'),
});

const limitsFrom = (formData: FormData) =>
  LimitsSchema.parse({
    sessionsPerMinute: formData.get('sessionsPerMinute'),
    messagesPerMinute: formData.get('messagesPerMinute'),
    messagesPerSession: formData.get('messagesPerSession'),
    monthlyMessageCap: formData.get('monthlyCap'),
  });

export async function createToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.create', async () => {
    const { actor } = await requireSession();
    const parsed = Schema.parse({
      label: formData.get('label'),
      environment: formData.get('environment') || 'production',
      allowedOrigins: formData.get('allowedOrigins') ?? '',
      serverOnly: formData.get('serverOnly') === 'on',
    });
    if (!parsed.serverOnly && !parsed.allowedOrigins.length) {
      throw new svc.ServiceError('Add at least one allowed origin, or make this a server-to-server key.');
    }
    const limits = limitsFrom(formData);

    // Browser keys always allow the console's own origin, so the Playground
    // works without the user having to remember to add it.
    const { db, config } = getContainer();
    const consoleOrigin = new URL(config.app.publicUrl).origin;
    const allowedOrigins = parsed.serverOnly
      ? []
      : parsed.allowedOrigins.includes(consoleOrigin)
        ? parsed.allowedOrigins
        : [...parsed.allowedOrigins, consoleOrigin];

    await svc.createKey(db, actor, {
      label: parsed.label,
      environment: parsed.environment,
      allowedOrigins,
      ...limits,
    });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function revokeToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.revoke', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    await svc.revokeKey(getContainer().db, actor, id);
    await invalidate({ type: 'key', id });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function deleteToken(formData: FormData): Promise<ActionResult> {
  return runAction('key.delete', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    await svc.deleteKey(getContainer().db, actor, id);
    await invalidate({ type: 'key', id });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function updateTokenLimits(formData: FormData): Promise<ActionResult> {
  return runAction('key.limits', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    await svc.updateKeyLimits(getContainer().db, actor, id, limitsFrom(formData));
    await invalidate({ type: 'key', id });
    revalidatePath('/dashboard/tokens');
    return undefined;
  });
}

/** Returns the secret once. The console never shows it again. */
export async function createIdentityKeyAction(formData: FormData): Promise<ActionResult<{ kid: string; secret: string }>> {
  return runAction('identity_key.create', async () => {
    const { actor } = await requireSession();
    const environment = z.enum(['development', 'production']).parse(formData.get('environment'));
    const { db, keys } = getContainer();
    const created = await svc.createIdentityKey(db, keys, actor, environment);
    await invalidate({ type: 'ikey', id: created.environmentId });
    revalidatePath('/dashboard/tokens');
    return { kid: created.kid, secret: created.secret };
  });
}

export async function revokeIdentityKeyAction(formData: FormData): Promise<ActionResult> {
  return runAction('identity_key.revoke', async () => {
    const { actor } = await requireSession();
    const { environmentId } = await svc.revokeIdentityKey(getContainer().db, actor, z.string().uuid().parse(formData.get('id')));
    await invalidate({ type: 'ikey', id: environmentId });
    revalidatePath('/dashboard/tokens');
    return undefined;
  });
}
