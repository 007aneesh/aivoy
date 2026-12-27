'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { checkKey } from '@/lib/check-key';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { invalidate } from '@/lib/invalidate';
import { openCredential } from '@aivoy/runtime-core';
import { listChatModels } from '@/lib/provider-models';
import { providerOf, PROVIDERS } from '@/lib/providers';
import * as svc from '@/lib/services';
import { can, createCredential, deleteCredential, ServiceError } from '@/lib/services';

const ProviderEnum = z.enum(['openai', 'anthropic', 'gemini', 'grok', 'groq']);

const PROVIDER_BASE_URLS: Record<string, string | null> = {
  openai: null,
  anthropic: null,
  gemini: null,
  grok: 'https://api.x.ai/v1',
  // Groq is OpenAI-compatible; we store it as `openai` provider with a baseUrl override.
  groq: 'https://api.groq.com/openai/v1',
};

const Model = z.string().trim().min(1, 'Enter a model name').max(80);

const Schema = z.object({
  provider: ProviderEnum,
  label: z.string().trim().min(1).max(60),
  apiKey: z.string().trim().min(8),
  model: Model,
  baseUrl: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

export async function createProvider(formData: FormData): Promise<ActionResult> {
  return runAction('credential.create', async () => {
    const { actor } = await requireSession();
    const parsed = Schema.parse({
      provider: formData.get('provider'),
      label: formData.get('label'),
      apiKey: formData.get('apiKey'),
      model: formData.get('model'),
      baseUrl: formData.get('baseUrl') || undefined,
    });

    // Map "groq" UI choice to underlying openai provider with the Groq base URL.
    const dbProvider = parsed.provider === 'groq' ? 'openai' : parsed.provider;
    const baseUrl = parsed.baseUrl ?? PROVIDER_BASE_URLS[parsed.provider] ?? null;

    const { db, keys, logger } = getContainer();
    can(actor, 'credentials.manage');
    if (!parsed.baseUrl) {
      const { name } = PROVIDERS[parsed.provider];
      const result = await checkKey(parsed.provider, parsed.apiKey);
      if (result === 'refused') throw new ServiceError(`${name} does not accept this key. Copy it again from ${name}, all of it, and check that it is still active.`);
      if (result === 'unknown') logger.warn('credential.not_checked', { provider: parsed.provider });
    }
    await createCredential(db, keys, actor, {
      provider: dbProvider,
      label: `${parsed.label}${parsed.provider === 'groq' ? ' (Groq)' : ''}`,
      apiKey: parsed.apiKey,
      model: parsed.model,
      baseUrl,
    });

    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

/** The chat models a connected account can use, from the provider itself. Null when there is no list. */
export async function loadModels(formData: FormData): Promise<ActionResult<string[] | null>> {
  return runAction('credential.models', async () => {
    const { actor } = await requireSession();
    can(actor, 'credentials.manage');
    const { db, keys, logger } = getContainer();
    const opened = await openCredential(db, keys, actor.organizationId, z.string().uuid().parse(formData.get('id')));
    if (!opened) throw new ServiceError('Credential not found.', 404);
    const provider = providerOf(opened.credential);
    if (!provider) return null;
    const models = await listChatModels(provider, opened.apiKey);
    if (!models) logger.warn('credential.models_not_listed', { provider });
    return models;
  });
}

export async function changeModel(formData: FormData): Promise<ActionResult> {
  return runAction('credential.change_model', async () => {
    const { actor } = await requireSession();
    await svc.changeModel(getContainer().db, actor, z.string().uuid().parse(formData.get('id')), Model.parse(formData.get('model') ?? ''));
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}

export async function deleteProvider(formData: FormData): Promise<ActionResult> {
  return runAction('credential.delete', async () => {
    const { actor } = await requireSession();
    const id = z.string().uuid().parse(formData.get('id'));
    await deleteCredential(getContainer().db, actor, id);
    await invalidate({ type: 'cred', id });
    revalidatePath('/dashboard', 'layout');
    return undefined;
  });
}
