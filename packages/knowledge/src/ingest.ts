import { EMBEDDING_DIMENSIONS } from '@aivoy/db/schema';
import { schema, type Db } from '@aivoy/db';
import { ModelError, type EmbeddingPort, type ModelRef } from '@aivoy/llm';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { sha256, type BlobStore } from './blobs';
import { chunkMarkdown, embeddingText } from './chunk';
import { PermanentError } from '@aivoy/net';
import type { Parser } from './parser';

/** About 2.5 million tokens. Above it, one upload would cost more than its owner likely expects. */
export const MAX_CHUNKS = 5_000;
const INSERT_BATCH = 200;

export interface IngestDeps {
  db: Db;
  blobs: BlobStore;
  parse: Parser;
  embedder: EmbeddingPort;
  /** Decrypts a credential of the organization, or null when it is gone. */
  openCredential(organizationId: string, credentialId: string): Promise<Pick<ModelRef, 'provider' | 'baseUrl' | 'apiKey'> | null>;
}

export type IngestOutcome = 'ready' | 'superseded' | 'gone';

/** What the console shows for a failure. Provider and internal error text stays in the logs. */
export function publicMessage(error: unknown): string {
  if (error instanceof PermanentError) return error.message;
  if (!(error instanceof ModelError)) return 'Something went wrong while processing this document.';
  switch (error.kind) {
    case 'auth_failed':
      return "The embedding provider rejected the collection's API key.";
    case 'rate_limited':
      return 'The embedding provider is rate limiting requests.';
    case 'timeout':
    case 'unavailable':
      return 'The embedding provider is not responding.';
    default:
      return 'The embedding provider refused the request. Check the collection\'s embedding model.';
  }
}

/** True when another attempt could succeed. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof PermanentError) return false;
  return error instanceof ModelError ? error.transient || error.kind === 'cancelled' : true;
}

/**
 * Reads, chunks and embeds one document, then swaps its chunks in one
 * transaction: search sees the old version or the new one, never a mix.
 * Unchanged passages keep their vectors. Safe to run twice.
 */
export async function ingestDocument(deps: IngestDeps, documentId: string, signal?: AbortSignal): Promise<IngestOutcome> {
  const { db } = deps;
  const [document] = await db.update(schema.kbDocuments).set({ status: 'processing', updatedAt: new Date() }).where(eq(schema.kbDocuments.id, documentId)).returning();
  if (!document) return 'gone';
  const [collection] = await db.select().from(schema.kbCollections).where(eq(schema.kbCollections.id, document.collectionId));
  if (!collection) return 'gone';
  const { organizationId } = document;

  const [blob] = document.blobId ? await db.select().from(schema.kbBlobs).where(eq(schema.kbBlobs.id, document.blobId)) : [];
  if (!blob) throw new PermanentError('The original file is missing. Upload it again.');

  const parsed = await deps.parse(await deps.blobs.read(blob), document.mimeType);
  const title = parsed.title ?? document.title;
  const chunks = chunkMarkdown(parsed.markdown).map((c) => {
    const text = embeddingText(title, c);
    return { ...c, text, hash: sha256(`${collection.embeddingModel}\n${text}`) };
  });
  if (chunks.length > MAX_CHUNKS) throw new PermanentError(`This document is too long (${chunks.length} passages, at most ${MAX_CHUNKS}). Split it into smaller files.`);

  const vectors = new Map<string, number[]>();
  const hashes = [...new Set(chunks.map((c) => c.hash))];
  for (let i = 0; i < hashes.length; i += 1_000) {
    const known = await db
      .selectDistinctOn([schema.kbChunks.contentHash], { hash: schema.kbChunks.contentHash, embedding: schema.kbChunks.embedding })
      .from(schema.kbChunks)
      .where(and(eq(schema.kbChunks.collectionId, collection.id), inArray(schema.kbChunks.contentHash, hashes.slice(i, i + 1_000))));
    for (const k of known) vectors.set(k.hash, k.embedding);
  }
  const missing = [...new Map(chunks.filter((c) => !vectors.has(c.hash)).map((c) => [c.hash, c.text]))];
  if (missing.length) {
    const credential = await deps.openCredential(organizationId, collection.embeddingCredentialId);
    if (!credential) throw new PermanentError("The collection's provider credential no longer exists.");
    const result = await deps.embedder.embed({
      model: { ...credential, model: collection.embeddingModel, credentialId: collection.embeddingCredentialId },
      texts: missing.map(([, text]) => text),
      purpose: 'document',
      dimensions: EMBEDDING_DIMENSIONS,
      signal,
    });
    missing.forEach(([hash], i) => vectors.set(hash, result.vectors[i]!));
  }

  return db.transaction(async (tx) => {
    const [current] = await tx.select({ blobId: schema.kbDocuments.blobId }).from(schema.kbDocuments).where(eq(schema.kbDocuments.id, documentId)).for('update');
    if (!current) return 'gone';
    // Newer content arrived while this ran; its own job writes the chunks.
    if (current.blobId !== blob.id) return 'superseded';
    await tx.delete(schema.kbChunks).where(eq(schema.kbChunks.documentId, documentId));
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      await tx.insert(schema.kbChunks).values(
        chunks.slice(i, i + INSERT_BATCH).map((c) => ({
          organizationId,
          collectionId: collection.id,
          documentId,
          position: c.position,
          headingPath: c.headingPath,
          content: c.content,
          contentHash: c.hash,
          tokens: c.tokens,
          embedding: vectors.get(c.hash)!,
          search: sql`setweight(to_tsvector('english', ${[title, ...c.headingPath].join(' ')}), 'A') || setweight(to_tsvector('english', ${c.content}), 'B')`,
        })),
      );
    }
    await tx
      .update(schema.kbDocuments)
      .set({
        status: 'ready',
        error: null,
        title,
        contentHash: blob.sha256,
        version: sql`${schema.kbDocuments.version} + 1`,
        chunkCount: chunks.length,
        tokenCount: chunks.reduce((n, c) => n + c.tokens, 0),
        updatedAt: new Date(),
      })
      .where(eq(schema.kbDocuments.id, documentId));
    return 'ready';
  });
}
