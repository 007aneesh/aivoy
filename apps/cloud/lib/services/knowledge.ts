import { EMBEDDING_DIMENSIONS } from '@aivoy/db/schema';
import { schema, type Db } from '@aivoy/db';
import { checkUrl, CrawlConfig, MAX_BLOB_BYTES, MIME, mimeForFile, saveDocument, UPLOAD_EXTENSIONS, type DocumentDeps } from '@aivoy/knowledge';
import { canEmbed, ModelError, type EmbeddingPort } from '@aivoy/llm';
import { openCredential } from '@aivoy/runtime-core';
import type { KeyProvider } from '@aivoy/secrets';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import { can, ServiceError, type DbOrTx, type ServiceActor, type Tx } from './types';

export interface CreateCollectionDeps {
  db: Db;
  keys: KeyProvider;
  embedder: EmbeddingPort;
}

export interface CollectionInput {
  name: string;
  description: string | null;
  credentialId: string;
  embeddingModel: string;
}

const byId = (actor: ServiceActor, id: string) => and(eq(schema.kbCollections.id, id), eq(schema.kbCollections.organizationId, actor.organizationId));

async function requireCollection(db: DbOrTx, actor: ServiceActor, id: string) {
  const [row] = await db.select().from(schema.kbCollections).where(byId(actor, id));
  if (!row) throw new ServiceError('Collection not found.', 404);
  return row;
}

/**
 * Creates a collection after one test call to the embedding model, so a wrong
 * model, key or vector size shows up here and not on every document later.
 */
export async function createCollection(deps: CreateCollectionDeps, actor: ServiceActor, input: CollectionInput): Promise<string> {
  can(actor, 'knowledge.edit');
  const opened = await openCredential(deps.db, deps.keys, actor.organizationId, input.credentialId);
  if (!opened) throw new ServiceError('Credential not found.', 404);
  const { provider, baseUrl } = opened.credential;
  if (!canEmbed(provider)) throw new ServiceError('This provider has no embedding models. Use an OpenAI, Gemini or OpenAI-compatible credential.');
  try {
    await deps.embedder.embed({
      model: { provider, baseUrl, apiKey: opened.apiKey, model: input.embeddingModel, credentialId: input.credentialId },
      texts: ['aivoy'],
      purpose: 'document',
      dimensions: EMBEDDING_DIMENSIONS,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    throw new ServiceError(embeddingProblem(e, input.embeddingModel));
  }
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.kbCollections)
      .values({ organizationId: actor.organizationId, name: input.name, description: input.description, embeddingCredentialId: input.credentialId, embeddingModel: input.embeddingModel })
      .onConflictDoNothing()
      .returning({ id: schema.kbCollections.id });
    if (!row) throw new ServiceError(`A collection named "${input.name}" already exists.`, 409);
    // Files and texts each have one source, made here so that adding a document never has to.
    await tx.insert(schema.kbSources).values([
      { organizationId: actor.organizationId, collectionId: row.id, type: 'upload', name: 'Uploaded files' },
      { organizationId: actor.organizationId, collectionId: row.id, type: 'text', name: 'Written text' },
    ]);
    await recordAudit(tx, actor, { action: 'knowledge.collection_created', targetType: 'kb_collection', targetId: row.id, metadata: { name: input.name, embeddingModel: input.embeddingModel } });
    return row.id;
  });
}

function embeddingProblem(e: ModelError, model: string): string {
  // aivoy's own message about the vector size carries no status and no provider text.
  if (e.kind === 'bad_request' && e.status === undefined) return e.message;
  if (e.kind === 'auth_failed') return 'The provider rejected this credential.';
  if (e.kind === 'bad_request') return `The provider does not accept "${model}" as an embedding model.`;
  return 'The embedding provider did not answer. Check the credential and try again.';
}

export async function listCollections(db: DbOrTx, actor: ServiceActor) {
  can(actor, 'config.read');
  return db
    .select({
      id: schema.kbCollections.id,
      name: schema.kbCollections.name,
      description: schema.kbCollections.description,
      embeddingModel: schema.kbCollections.embeddingModel,
      documents: sql<number>`count(${schema.kbDocuments.id})::int`,
      failed: sql<number>`(count(*) filter (where ${schema.kbDocuments.status} = 'failed'))::int`,
    })
    .from(schema.kbCollections)
    .leftJoin(schema.kbDocuments, eq(schema.kbDocuments.collectionId, schema.kbCollections.id))
    .where(eq(schema.kbCollections.organizationId, actor.organizationId))
    .groupBy(schema.kbCollections.id)
    .orderBy(asc(schema.kbCollections.name));
}

/** How many documents the console lists. Counts cover all of them. */
export const DOCUMENTS_SHOWN = 200;

export async function getCollection(db: DbOrTx, actor: ServiceActor, id: string) {
  can(actor, 'config.read');
  const collection = await requireCollection(db, actor, id);
  const sources = await db.select().from(schema.kbSources).where(eq(schema.kbSources.collectionId, id)).orderBy(asc(schema.kbSources.createdAt));
  const documents = await db
    .select({
      id: schema.kbDocuments.id,
      sourceId: schema.kbDocuments.sourceId,
      uri: schema.kbDocuments.uri,
      title: schema.kbDocuments.title,
      status: schema.kbDocuments.status,
      error: schema.kbDocuments.error,
      chunkCount: schema.kbDocuments.chunkCount,
      updatedAt: schema.kbDocuments.updatedAt,
    })
    .from(schema.kbDocuments)
    .where(eq(schema.kbDocuments.collectionId, id))
    .orderBy(sql`${schema.kbDocuments.status} = 'failed' desc`, desc(schema.kbDocuments.updatedAt))
    .limit(DOCUMENTS_SHOWN);
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      ready: sql<number>`(count(*) filter (where ${schema.kbDocuments.status} = 'ready'))::int`,
      failed: sql<number>`(count(*) filter (where ${schema.kbDocuments.status} = 'failed'))::int`,
      chunks: sql<number>`coalesce(sum(${schema.kbDocuments.chunkCount}), 0)::int`,
    })
    .from(schema.kbDocuments)
    .where(eq(schema.kbDocuments.collectionId, id));
  return { collection, sources, documents, counts: counts! };
}

/**
 * True when every collection exists in the organization. Locks them until the
 * transaction ends, so none can be deleted while a draft or a release starts
 * to use it.
 */
export async function lockCollections(tx: Tx, organizationId: string, ids: string[]): Promise<boolean> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return true;
  const rows = await tx
    .select({ id: schema.kbCollections.id })
    .from(schema.kbCollections)
    .where(and(eq(schema.kbCollections.organizationId, organizationId), inArray(schema.kbCollections.id, wanted)))
    .for('share');
  return rows.length === wanted.length;
}

/** Where a collection is in use: the draft, or environments whose live version searches it. */
async function usedBy(tx: Tx, organizationId: string, id: string): Promise<string[]> {
  const uses = (column: unknown) => sql`${column} @> ${JSON.stringify([id])}::jsonb`;
  const [draft] = await tx
    .select({ id: schema.assistants.id })
    .from(schema.assistants)
    .where(and(eq(schema.assistants.organizationId, organizationId), uses(sql`${schema.assistants.knowledge} -> 'collectionIds'`)));
  const live = await tx
    .select({ name: schema.environments.name })
    .from(schema.environments)
    .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
    .where(and(eq(schema.environments.organizationId, organizationId), uses(sql`${schema.assistantVersions.snapshot} #> '{knowledge,collectionIds}'`)))
    .orderBy(asc(schema.environments.name));
  return [...(draft ? ['the assistant draft'] : []), ...live.map((e) => `the version live in ${e.name}`)];
}

export async function deleteCollection(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'knowledge.edit');
  await db.transaction(async (tx) => {
    await tx.select({ id: schema.kbCollections.id }).from(schema.kbCollections).where(byId(actor, id)).for('update');
    const uses = await usedBy(tx, actor.organizationId, id);
    if (uses.length) throw new ServiceError(`This collection is used by ${uses.join(' and ')}. Remove it on the Assistant page and publish first.`, 409);
    const [row] = await tx.delete(schema.kbCollections).where(byId(actor, id)).returning({ name: schema.kbCollections.name });
    if (!row) throw new ServiceError('Collection not found.', 404);
    await recordAudit(tx, actor, { action: 'knowledge.collection_deleted', targetType: 'kb_collection', targetId: id, metadata: { name: row.name } });
  });
}

async function builtInSource(db: DbOrTx, collectionId: string, type: 'upload' | 'text'): Promise<string> {
  const [row] = await db.select({ id: schema.kbSources.id }).from(schema.kbSources).where(and(eq(schema.kbSources.collectionId, collectionId), eq(schema.kbSources.type, type)));
  if (!row) throw new ServiceError('Collection not found.', 404);
  return row.id;
}

/** Adds a file, or replaces the one with the same name. */
export async function uploadDocument(deps: DocumentDeps, actor: ServiceActor, collectionId: string, file: { name: string; bytes: Uint8Array }): Promise<string> {
  can(actor, 'knowledge.edit');
  const name = file.name.replace(/^.*[\\/]/, '').trim().slice(0, 300);
  const mimeType = mimeForFile(name);
  if (!mimeType) throw new ServiceError(`"${name}" is not a supported file type. Supported: ${UPLOAD_EXTENSIONS.join(', ')}.`);
  if (!file.bytes.byteLength) throw new ServiceError(`"${name}" is empty.`);
  if (file.bytes.byteLength > MAX_BLOB_BYTES) throw new ServiceError(`"${name}" is larger than ${MAX_BLOB_BYTES / 1024 / 1024} MB.`);
  await requireCollection(deps.db, actor, collectionId);
  const sourceId = await builtInSource(deps.db, collectionId, 'upload');
  return saveDocument(deps, { organizationId: actor.organizationId, collectionId, sourceId, uri: name, title: name, mimeType }, file.bytes, (tx, id) =>
    recordAudit(tx, actor, { action: 'knowledge.document_uploaded', targetType: 'kb_document', targetId: id, metadata: { name, bytes: file.bytes.byteLength } }),
  );
}

/** Adds text written in the console, or replaces the one with the same title. */
export async function saveText(deps: DocumentDeps, actor: ServiceActor, collectionId: string, input: { title: string; text: string }): Promise<string> {
  can(actor, 'knowledge.edit');
  await requireCollection(deps.db, actor, collectionId);
  const sourceId = await builtInSource(deps.db, collectionId, 'text');
  // A first heading makes the title part of the document, so parsing keeps it.
  const markdown = `# ${input.title}\n\n${input.text}`;
  return saveDocument(deps, { organizationId: actor.organizationId, collectionId, sourceId, uri: input.title, title: input.title, mimeType: MIME.markdown }, new TextEncoder().encode(markdown), (tx, id) =>
    recordAudit(tx, actor, { action: 'knowledge.text_saved', targetType: 'kb_document', targetId: id, metadata: { title: input.title } }),
  );
}

export interface WebsiteInput {
  url: string;
  include: string[];
  exclude: string[];
  maxPages: number;
  resyncHours: number | null;
}

export async function addWebsite(deps: DocumentDeps & { allowPrivate: boolean }, actor: ServiceActor, collectionId: string, input: WebsiteInput): Promise<string> {
  can(actor, 'knowledge.edit');
  await requireCollection(deps.db, actor, collectionId);
  // The worker checks again when it connects; this tells the user now.
  const url = checkUrl(input.url, deps.allowPrivate);
  const config = CrawlConfig.parse({ url: url.toString(), include: input.include, exclude: input.exclude, maxPages: input.maxPages });
  await deps.jobs.ready();
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.kbSources)
      .values({ organizationId: actor.organizationId, collectionId, type: 'crawl', name: url.host + (url.pathname === '/' ? '' : url.pathname), config, resyncHours: input.resyncHours, status: 'syncing' })
      .returning({ id: schema.kbSources.id });
    await deps.jobs.send(tx, 'kb.crawl', { sourceId: row!.id }, row!.id);
    await recordAudit(tx, actor, { action: 'knowledge.website_added', targetType: 'kb_source', targetId: row!.id, metadata: { url: config.url, maxPages: config.maxPages, resyncHours: input.resyncHours } });
    return row!.id;
  });
}

const websiteOf = (actor: ServiceActor, id: string) => and(eq(schema.kbSources.id, id), eq(schema.kbSources.organizationId, actor.organizationId), eq(schema.kbSources.type, 'crawl'));

/** Crawls a website again now. */
export async function syncWebsite(deps: DocumentDeps, actor: ServiceActor, sourceId: string): Promise<void> {
  can(actor, 'knowledge.edit');
  await deps.jobs.ready();
  await deps.db.transaction(async (tx) => {
    const [row] = await tx.update(schema.kbSources).set({ status: 'syncing', error: null }).where(websiteOf(actor, sourceId)).returning({ name: schema.kbSources.name });
    if (!row) throw new ServiceError('Website not found.', 404);
    await deps.jobs.send(tx, 'kb.crawl', { sourceId }, sourceId);
    await recordAudit(tx, actor, { action: 'knowledge.website_synced', targetType: 'kb_source', targetId: sourceId, metadata: { name: row.name } });
  });
}

/** Removes a website and its pages. */
export async function deleteWebsite(db: Db, actor: ServiceActor, sourceId: string): Promise<void> {
  can(actor, 'knowledge.edit');
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(schema.kbSources).where(websiteOf(actor, sourceId)).returning({ name: schema.kbSources.name });
    if (!row) throw new ServiceError('Website not found.', 404);
    await recordAudit(tx, actor, { action: 'knowledge.website_deleted', targetType: 'kb_source', targetId: sourceId, metadata: { name: row.name } });
  });
}

const documentOf = (actor: ServiceActor, id: string) => and(eq(schema.kbDocuments.id, id), eq(schema.kbDocuments.organizationId, actor.organizationId));

/** Processes a document again, for example after fixing the credential. */
export async function retryDocument(deps: DocumentDeps, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'knowledge.edit');
  await deps.jobs.ready();
  await deps.db.transaction(async (tx) => {
    const [row] = await tx.update(schema.kbDocuments).set({ status: 'pending', error: null, updatedAt: new Date() }).where(documentOf(actor, id)).returning({ title: schema.kbDocuments.title });
    if (!row) throw new ServiceError('Document not found.', 404);
    await deps.jobs.send(tx, 'kb.ingest', { documentId: id }, id);
    await recordAudit(tx, actor, { action: 'knowledge.document_retried', targetType: 'kb_document', targetId: id, metadata: { title: row.title } });
  });
}

export async function deleteDocument(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'knowledge.edit');
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(schema.kbDocuments).where(documentOf(actor, id)).returning({ title: schema.kbDocuments.title });
    if (!row) throw new ServiceError('Document not found.', 404);
    await recordAudit(tx, actor, { action: 'knowledge.document_deleted', targetType: 'kb_document', targetId: id, metadata: { title: row.title } });
  });
}
