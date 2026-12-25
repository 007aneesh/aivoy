import { createHash, randomUUID } from 'node:crypto';
import type { StorageConfig } from '@aivoy/config';
import type { KbBlob, schema } from '@aivoy/db';
import { AwsClient } from 'aws4fetch';

/** Largest file, page or text accepted. */
export const MAX_BLOB_BYTES = 20 * 1024 * 1024;

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

type NewBlob = typeof schema.kbBlobs.$inferInsert;

/** Original files, in Postgres or an S3-compatible bucket. Rows say where each one is, so turning S3 on keeps old files readable. */
export class BlobStore {
  private readonly s3: { client: AwsClient; base: string } | null;

  constructor(config: StorageConfig, private readonly fetch: typeof globalThis.fetch = globalThis.fetch) {
    const s3 = config.s3;
    this.s3 = s3
      ? {
          client: new AwsClient({ accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey, region: s3.region, service: 's3' }),
          base: `${s3.endpoint.replace(/\/+$/, '')}/${s3.bucket}`,
        }
      : null;
  }

  get mode(): 'postgres' | 's3' {
    return this.s3 ? 's3' : 'postgres';
  }

  /** Stores the bytes where needed and returns the row to insert, in the caller's transaction. */
  async prepare(organizationId: string, bytes: Uint8Array): Promise<NewBlob> {
    const row = { organizationId, sha256: sha256(bytes), sizeBytes: bytes.byteLength };
    if (!this.s3) return { ...row, storage: 'postgres', data: Buffer.from(bytes) };
    const storageKey = `aivoy/${organizationId}/${randomUUID()}`;
    await this.request('PUT', storageKey, bytes);
    return { ...row, storage: 's3', storageKey };
  }

  /** Removes what {@link prepare} stored when its row was not committed. */
  async discard(blob: NewBlob): Promise<void> {
    if (blob.storage === 's3' && blob.storageKey) await this.request('DELETE', blob.storageKey);
  }

  async read(blob: KbBlob): Promise<Uint8Array> {
    if (blob.storage === 'postgres') return blob.data!;
    return new Uint8Array(await (await this.request('GET', blob.storageKey!)).arrayBuffer());
  }

  private async request(method: 'GET' | 'PUT' | 'DELETE', key: string, body?: Uint8Array): Promise<Response> {
    if (!this.s3) throw new Error('This file is stored in S3, but no S3 storage is configured (AIVOY_S3_*)');
    const signed = await this.s3.client.sign(`${this.s3.base}/${key}`, { method, ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}) });
    const res = await this.fetch(signed, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`S3 ${method} failed with status ${res.status}`);
    return res;
  }
}
