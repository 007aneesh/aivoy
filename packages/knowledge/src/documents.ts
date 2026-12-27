import { schema, type Db } from '@aivoy/db';
import { sql } from 'drizzle-orm';
import type { BlobStore } from './blobs';
import type { JobSender } from './queue';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface DocumentDeps {
  db: Db;
  blobs: BlobStore;
  jobs: JobSender;
}

export type DocumentInput = Pick<typeof schema.kbDocuments.$inferInsert, 'organizationId' | 'collectionId' | 'sourceId' | 'uri' | 'title' | 'mimeType'>;

/** Creates a document or replaces its content, and queues it, in one transaction. The replaced file is removed by `kb.cleanup`. */
export async function saveDocument(deps: DocumentDeps, input: DocumentInput, bytes: Uint8Array, also?: (tx: Tx, id: string) => Promise<void>): Promise<string> {
  await deps.jobs.ready();
  const blob = await deps.blobs.prepare(input.organizationId, bytes);
  try {
    return await deps.db.transaction(async (tx) => {
      const [{ id: blobId }] = (await tx.insert(schema.kbBlobs).values(blob).returning({ id: schema.kbBlobs.id })) as [{ id: string }];
      const [{ id }] = (await tx
        .insert(schema.kbDocuments)
        .values({ ...input, blobId })
        .onConflictDoUpdate({
          target: [schema.kbDocuments.sourceId, schema.kbDocuments.uri],
          set: { title: input.title, mimeType: input.mimeType, blobId, status: 'pending', error: null, updatedAt: sql`now()` },
        })
        .returning({ id: schema.kbDocuments.id })) as [{ id: string }];
      await deps.jobs.send(tx, 'kb.ingest', { documentId: id }, id);
      await also?.(tx, id);
      return id;
    });
  } catch (e) {
    await deps.blobs.discard(blob).catch(() => {});
    throw e;
  }
}
