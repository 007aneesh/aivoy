'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { KNOWLEDGE_MODES } from '@aivoy/core';
import { MAX_COLLECTIONS } from '@aivoy/knowledge';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { saveDraft } from '@/lib/services';

/** Trimmed text; blank or missing becomes undefined so the draft stores null. */
const optionalString = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((s) => (s ? s : undefined));

/** Empty → undefined; accepts http(s) URLs and bare domains (normalized to https://…). */
function tryParseHttpUrl(raw: string): string | null {
  const candidates = [
    raw,
    raw.startsWith('//') ? `https:${raw}` : null,
    `https://${raw}`,
  ].filter((x): x is string => !!x);
  for (const c of candidates) {
    try {
      const u = new URL(c);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch {
      /* try next */
    }
  }
  return null;
}

const optionalHttpAvatarUrl = z
  .preprocess((raw) => {
    if (raw === null || raw === undefined) return '';
    return typeof raw === 'string' ? raw.trim() : '';
  }, z.string().max(500))
  .transform((s) => (s === '' ? undefined : s))
  .superRefine((val, ctx) => {
    if (val === undefined) return;
    if (!tryParseHttpUrl(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Invalid URL — use a full link (https://…) or a domain like cdn.example.com/avatar.png',
      });
    }
  })
  .transform((val): string | undefined => {
    if (val === undefined) return undefined;
    return tryParseHttpUrl(val) ?? undefined;
  });

const Schema = z.object({
  name: z.string().trim().min(1).max(60),
  greeting: optionalString(280),
  systemPrompt: optionalString(4000),
  suggestedPrompts: z
    .string()
    .transform((s) =>
      s
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean)
        .slice(0, 8),
    ),
  providerCredentialId: z.string().uuid().optional().or(z.literal('').transform(() => undefined)),
  avatarUrl: optionalHttpAvatarUrl,
  themeAccent: optionalString(20).pipe(
    z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex like #7c3aed')
      .or(z.undefined())
      .optional(),
  ),
  themeMode: z.enum(['auto', 'light', 'dark']).optional(),
  themePosition: z.enum(['bottom-right', 'bottom-left']).optional(),
  collectionIds: z.array(z.string().uuid()).max(MAX_COLLECTIONS, `Choose at most ${MAX_COLLECTIONS} collections`),
  knowledgeMode: z.enum(KNOWLEDGE_MODES),
});

/** Saves the draft. Live chat changes only when someone publishes it. */
export async function saveAssistant(formData: FormData): Promise<ActionResult> {
  return runAction('assistant.save', async () => {
    const { actor } = await requireSession();
    const parsed = Schema.parse({
      name: formData.get('name'),
      greeting: formData.get('greeting'),
      systemPrompt: formData.get('systemPrompt'),
      suggestedPrompts: formData.get('suggestedPrompts'),
      providerCredentialId: formData.get('providerCredentialId') || undefined,
      avatarUrl: formData.get('avatarUrl'),
      themeAccent: formData.get('themeAccent'),
      themeMode: formData.get('themeMode') || undefined,
      themePosition: formData.get('themePosition') || undefined,
      collectionIds: formData.getAll('collectionIds'),
      knowledgeMode: formData.get('knowledgeMode') || 'auto',
    });

    const theme: Record<string, unknown> = {};
    if (parsed.themeAccent) theme.accent = parsed.themeAccent;
    if (parsed.themeMode) theme.mode = parsed.themeMode;
    if (parsed.themePosition) theme.position = parsed.themePosition;

    await saveDraft(getContainer().db, actor, {
      name: parsed.name,
      greeting: parsed.greeting ?? null,
      systemPrompt: parsed.systemPrompt ?? null,
      suggestedPrompts: parsed.suggestedPrompts,
      providerCredentialId: parsed.providerCredentialId ?? null,
      avatarUrl: parsed.avatarUrl ?? null,
      theme,
      knowledge: parsed.collectionIds.length ? { collectionIds: parsed.collectionIds, mode: parsed.knowledgeMode } : null,
    });

    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
