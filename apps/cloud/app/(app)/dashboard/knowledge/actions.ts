'use server';

import { createEmbedder } from '@aivoy/llm';
import { MAX_PAGES } from '@aivoy/knowledge';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/lib/actions';
import { requireSession } from '@/lib/auth/session';
import { getContainer } from '@/lib/container';
import { getKnowledge } from '@/lib/knowledge';
import * as svc from '@/lib/services';

const Id = z.string().uuid();
const id = (fd: FormData, name = 'id') => Id.parse(fd.get(name));

/** Runs `fn` as the signed-in user, then refreshes the pages that list knowledge. */
function action(name: string, fn: (actor: svc.ServiceActor) => Promise<unknown>): Promise<ActionResult> {
  return runAction(name, async () => {
    const { actor } = await requireSession();
    await fn(actor);
    revalidatePath('/dashboard/knowledge', 'layout');
    return undefined;
  });
}

const Collection = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80),
  description: z.string().trim().max(400).transform((v) => v || null),
  credentialId: Id,
  embeddingModel: z.string().trim().min(1, 'Enter an embedding model').max(120),
});

export async function createCollection(fd: FormData): Promise<ActionResult> {
  let created = '';
  const result = await action('knowledge.collection_create', async (actor) => {
    const { db, keys } = getContainer();
    created = await svc.createCollection({ db, keys, embedder: createEmbedder({ retry: { attempts: 0, baseMs: 0, maxMs: 0 } }) }, actor, Collection.parse({ name: fd.get('name'), description: fd.get('description') ?? '', credentialId: fd.get('credentialId'), embeddingModel: fd.get('embeddingModel') }));
  });
  if (result.ok) redirect(`/dashboard/knowledge/${created}`);
  return result;
}

export async function deleteCollection(fd: FormData): Promise<ActionResult> {
  const result = await action('knowledge.collection_delete', (actor) => svc.deleteCollection(getContainer().db, actor, id(fd)));
  if (result.ok) redirect('/dashboard/knowledge');
  return result;
}

export async function uploadDocument(fd: FormData): Promise<ActionResult> {
  return action('knowledge.upload', async (actor) => {
    const file = fd.get('file');
    if (!(file instanceof File)) throw new svc.ServiceError('Choose a file.');
    await svc.uploadDocument(getKnowledge(), actor, id(fd, 'collectionId'), { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  });
}

const Text = z.object({ title: z.string().trim().min(1, 'Enter a title').max(200), text: z.string().trim().min(1, 'Enter some text').max(500_000) });

export async function saveText(fd: FormData): Promise<ActionResult> {
  return action('knowledge.text', (actor) => svc.saveText(getKnowledge(), actor, id(fd, 'collectionId'), Text.parse({ title: fd.get('title'), text: fd.get('text') })));
}

const lines = z.string().transform((v) => v.split('\n').map((l) => l.trim()).filter(Boolean));
const Website = z.object({
  url: z.string().trim().min(1, 'Enter an address').transform((v) => (/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`)),
  include: lines,
  exclude: lines,
  maxPages: z.coerce.number().int().min(1).max(MAX_PAGES),
  resyncHours: z.enum(['', '24', '168', '720']).transform((v) => (v ? Number(v) : null)),
});

export async function addWebsite(fd: FormData): Promise<ActionResult> {
  return action('knowledge.website', (actor) =>
    svc.addWebsite(
      { ...getKnowledge(), allowPrivate: getContainer().config.worker.crawlAllowPrivate },
      actor,
      id(fd, 'collectionId'),
      Website.parse({ url: fd.get('url'), include: fd.get('include') ?? '', exclude: fd.get('exclude') ?? '', maxPages: fd.get('maxPages'), resyncHours: fd.get('resyncHours') }),
    ),
  );
}

export async function syncWebsite(fd: FormData): Promise<ActionResult> {
  return action('knowledge.website_sync', (actor) => svc.syncWebsite(getKnowledge(), actor, id(fd)));
}

export async function deleteWebsite(fd: FormData): Promise<ActionResult> {
  return action('knowledge.website_delete', (actor) => svc.deleteWebsite(getContainer().db, actor, id(fd)));
}

export async function retryDocument(fd: FormData): Promise<ActionResult> {
  return action('knowledge.document_retry', (actor) => svc.retryDocument(getKnowledge(), actor, id(fd)));
}

export async function deleteDocument(fd: FormData): Promise<ActionResult> {
  return action('knowledge.document_delete', (actor) => svc.deleteDocument(getContainer().db, actor, id(fd)));
}
