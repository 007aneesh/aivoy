'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import * as svc from '@/lib/services';

const Schema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'Name must be a valid identifier (letters, numbers, _)')
    .min(2)
    .max(48),
  description: z.string().trim().min(1).max(400),
  webhookUrl: z.string().trim().url(),
  inputSchema: z
    .string()
    .trim()
    .min(2)
    .transform((s, ctx) => {
      try {
        const parsed: unknown = JSON.parse(s);
        if (!parsed || typeof parsed !== 'object') {
          ctx.addIssue({ code: 'custom', message: 'Schema must be a JSON object' });
          return z.NEVER;
        }
        return parsed as Record<string, unknown>;
      } catch (e) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid JSON: ${(e as Error).message}`,
        });
        return z.NEVER;
      }
    }),
  renderAs: z
    .string()
    .trim()
    .max(60)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  enabled: z.preprocess((v) => v === 'on' || v === true, z.boolean()),
});

function parseTool(formData: FormData) {
  const parsed = Schema.parse({
    name: formData.get('name'),
    description: formData.get('description'),
    webhookUrl: formData.get('webhookUrl'),
    inputSchema: formData.get('inputSchema'),
    renderAs: formData.get('renderAs') || undefined,
    enabled: formData.get('enabled'),
  });
  return { ...parsed, renderAs: parsed.renderAs ?? null };
}

export async function createTool(formData: FormData): Promise<ActionResult> {
  return runAction('tool.create', async () => {
    const { actor } = await requireSession();
    const { db, config } = getContainer();
    await svc.createTool(db, actor, parseTool(formData), { allowPrivate: config.runtime.webhookAllowPrivate });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function updateTool(formData: FormData): Promise<ActionResult> {
  return runAction('tool.update', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    const { db, config } = getContainer();
    await svc.updateTool(db, actor, id, parseTool(formData), { allowPrivate: config.runtime.webhookAllowPrivate });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function deleteTool(formData: FormData): Promise<ActionResult> {
  return runAction('tool.delete', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    await svc.deleteTool(getContainer().db, actor, id);
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
