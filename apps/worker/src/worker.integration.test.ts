/**
 * The bundled worker as a real process: what the Docker image runs. Parsers
 * load their libraries lazily, so only this shows that the bundle has them.
 * Skipped without TEST_DATABASE_URL.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import { BlobStore, JobSender, migrateQueue, mimeForFile, saveDocument } from '@aivoy/knowledge';
import { credentialAad, encryptSecret, LocalKeyProvider } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const root = join(__dirname, '..');
const fixtures = join(root, '../../packages/knowledge/fixtures');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

describe.skipIf(!url)('the worker process', () => {
  let database: Database;
  let jobs: JobSender;
  let provider: Server;
  let child: ChildProcess;
  let out = '';
  let dir: string;
  let port: number;
  let metricsPort: number;
  const headers: (string | undefined)[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aivoy-worker-'));
    execFileSync('pnpm', ['exec', 'tsup', '--out-dir', dir, '--silent'], { cwd: root });

    const name = `aivoy_test_worker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    const cfg = { url: target.toString(), ssl: 'auto' as const };
    await runMigrations(cfg);
    await migrateQueue(cfg);
    database = createDatabase(cfg);
    jobs = new JobSender(database.db);

    provider = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        headers.push(req.headers.authorization);
        const { input } = JSON.parse(raw) as { input: string[] };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ object: 'list', model: 'm', data: input.map((_, index) => ({ object: 'embedding', index, embedding: Array(1536).fill(0.01) })), usage: { prompt_tokens: 1, total_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));

    [port, metricsPort] = [await freePort(), await freePort()];
    const masterKey = Buffer.alloc(32, 7).toString('base64');
    child = spawn(process.execPath, [join(dir, 'worker.mjs')], {
      // An empty directory and environment, as in the image: nothing comes from the repository.
      cwd: dir,
      env: { PATH: process.env.PATH, AIVOY_IN_CONTAINER: '1', DATABASE_URL: cfg.url, AIVOY_MASTER_KEY: masterKey, AIVOY_WORKER_PORT: String(port), AIVOY_METRICS_PORT: '1', AIVOY_WORKER_METRICS_PORT: String(metricsPort) },
    });
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));

    const [org] = await database.db.insert(schema.organizations).values({ name: 'Acme', webhookSigningSecret: 'x' }).returning();
    const sealed = await encryptSecret(new LocalKeyProvider({ masterKey }), 'sk-from-database', credentialAad(org!.id));
    const [credential] = await database.db
      .insert(schema.providerCredentials)
      .values({ organizationId: org!.id, provider: 'openai', label: 'x', model: 'm', baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, encryptedKey: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyProvider: sealed.keyProvider, keyId: sealed.keyId })
      .returning();
    const [collection] = await database.db.insert(schema.kbCollections).values({ organizationId: org!.id, name: 'Docs', embeddingCredentialId: credential!.id, embeddingModel: 'm' }).returning();
    const [source] = await database.db.insert(schema.kbSources).values({ organizationId: org!.id, collectionId: collection!.id, type: 'upload', name: 'Files' }).returning();
    for (const [file, bytes] of [
      ['leave-policy.docx', readFileSync(join(fixtures, 'leave-policy.docx'))],
      ['warranty.pdf', readFileSync(join(fixtures, 'warranty.pdf'))],
      ['scanned.pdf', readFileSync(join(fixtures, 'scanned.pdf'))],
      ['page.html', Buffer.from('<main><h1>Hours</h1><p>Open from nine to five on weekdays.</p></main>')],
    ] as const) {
      await saveDocument({ db: database.db, blobs: new BlobStore({}), jobs }, { organizationId: org!.id, collectionId: collection!.id, sourceId: source!.id, uri: file, title: file, mimeType: mimeForFile(file)! }, bytes);
    }
  }, 90_000);

  afterAll(async () => {
    child?.kill('SIGKILL');
    provider?.close();
    await jobs?.stop();
    await database?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('turns every file type into chunks with the credential from the database, and serves health and metrics', async () => {
    const rows = () => database.db.select({ uri: schema.kbDocuments.uri, status: schema.kbDocuments.status, error: schema.kbDocuments.error, chunks: schema.kbDocuments.chunkCount }).from(schema.kbDocuments).orderBy(schema.kbDocuments.uri);
    await expect.poll(async () => (await rows()).filter((r) => r.status === 'pending' || r.status === 'processing').length, { timeout: 25_000, interval: 250, message: out }).toBe(0);
    expect(await rows(), out).toMatchObject([
      { uri: 'leave-policy.docx', status: 'ready', error: null },
      { uri: 'page.html', status: 'ready', chunks: 1 },
      { uri: 'scanned.pdf', status: 'failed', chunks: 0 },
      { uri: 'warranty.pdf', status: 'ready', error: null },
    ]);
    expect(new Set(headers)).toEqual(new Set(['Bearer sk-from-database']));
    const [chunk] = await database.db.select().from(schema.kbChunks).innerJoin(schema.kbDocuments, eq(schema.kbDocuments.id, schema.kbChunks.documentId)).where(eq(schema.kbDocuments.uri, 'page.html'));
    expect(chunk!.kb_chunks.content).toContain('nine to five');

    expect(await (await fetch(`http://127.0.0.1:${port}/api/live`)).json()).toEqual({ status: 'ok' });
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect([health.status, await health.json()]).toEqual([200, { status: 'ok', checks: { database: 'ok' } }]);
    const metrics = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
    expect(metrics).toMatch(/aivoy_kb_jobs_total\{.*job="kb\.ingest".*outcome="ok".*\} 4/);
    // The zeros that let the first failure raise an alert.
    expect(metrics).toMatch(/aivoy_kb_jobs_total\{.*job="kb\.cleanup".*outcome="failed".*\} 0/);
    expect(metrics).toMatch(/aivoy_llm_embedding_calls_total\{.*outcome="auth_failed".*\} 0/);
    expect(metrics).toMatch(/aivoy_kb_queue_lag_seconds/);
    expect(out).not.toContain('sk-from-database');
  });

  it('stops cleanly on SIGTERM', async () => {
    const code = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    expect(await code, out).toBe(0);
    expect(out).toContain('"msg":"container.stopped"');
  });
});
