/** The S3 side of BlobStore against an in-memory bucket. Postgres storage is covered by knowledge.integration.test.ts. */
import type { KbBlob } from '@aivoy/db';
import { describe, expect, it } from 'vitest';
import { BlobStore } from './blobs';

const s3 = { bucket: 'docs', endpoint: 'https://s3.example.com/', region: 'eu-west-1', accessKeyId: 'AKID', secretAccessKey: 'shh' };
const bytes = new TextEncoder().encode('hello');

function bucket() {
  const objects = new Map<string, Uint8Array>();
  const fetch = (async (input: Request) => {
    expect(input.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-west-1\/s3\/aws4_request/);
    if (input.method === 'PUT') objects.set(input.url, new Uint8Array(await input.arrayBuffer()));
    const found = objects.get(input.url);
    if (input.method === 'DELETE') return new Response(null, { status: objects.delete(input.url) ? 204 : 404 });
    return found ? new Response(found as Uint8Array<ArrayBuffer>) : new Response('NoSuchKey: secret detail', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { objects, fetch };
}

describe('BlobStore with S3', () => {
  it('stores, reads and deletes an object under its organization, and keeps bytes out of the row', async () => {
    const { objects, fetch } = bucket();
    const store = new BlobStore({ s3 }, fetch);
    const row = await store.prepare('org-1', bytes);
    expect(row).toMatchObject({ storage: 's3', sizeBytes: 5 });
    expect(row.data).toBeUndefined();
    expect([...objects.keys()]).toEqual([`https://s3.example.com/docs/${row.storageKey}`]);
    expect(row.storageKey).toMatch(/^aivoy\/org-1\//);
    expect(new TextDecoder().decode(await store.read(row as KbBlob))).toBe('hello');
    await store.discard(row);
    expect(objects.size).toBe(0);
    await store.discard(row); // Deleting again is not an error, so an interrupted cleanup can run twice.
  });

  it('still reads files stored in Postgres before S3 was turned on', async () => {
    const old = await new BlobStore({}).prepare('org-1', bytes);
    expect(new TextDecoder().decode(await new BlobStore({ s3 }, bucket().fetch).read(old as KbBlob))).toBe('hello');
  });

  it('says what is wrong when the object is missing or S3 was turned off', async () => {
    const row = { storage: 's3', storageKey: 'aivoy/org-1/x' } as KbBlob;
    await expect(new BlobStore({ s3 }, bucket().fetch).read(row)).rejects.toThrow('S3 GET failed with status 404');
    await expect(new BlobStore({}).read(row)).rejects.toThrow('AIVOY_S3_');
  });
});
