import 'server-only';
import { BlobStore, JobSender, type DocumentDeps } from '@aivoy/knowledge';
import { getContainer } from '@/lib/container';

const holder = globalThis as unknown as { __aivoyKnowledge?: DocumentDeps };

/** File storage and the job queue's sending side, made on first use and kept across dev reloads. */
export function getKnowledge(): DocumentDeps {
  const { config, db } = getContainer();
  holder.__aivoyKnowledge ??= { db, blobs: new BlobStore(config.storage), jobs: new JobSender(db) };
  return holder.__aivoyKnowledge;
}
