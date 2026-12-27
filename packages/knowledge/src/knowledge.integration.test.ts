/** Jobs against real Postgres, with a fake embedding model and a local website. Skipped without TEST_DATABASE_URL. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import { ModelError, type EmbedRequest } from '@aivoy/llm';
import { createLogger } from '@aivoy/observability';
import { and, asc, eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BlobStore } from './blobs';
import { matchesPattern, normalizeUrl } from './crawl';
import { saveDocument } from './documents';
import { parseDocument } from './parse';
import { createWorkerBoss, JobSender, migrateQueue, queueLagSeconds } from './queue';
import { createSafeFetch } from './safe-fetch';
import { createThreadPageReader, KnowledgeWorker } from './worker';

const url = process.env.TEST_DATABASE_URL;
const bytes = (s: string) => new TextEncoder().encode(s);
const logs: { msg: string }[] = [];

describe('crawl helpers', () => {
  it('normalizes addresses to one form per page', () => {
    expect(normalizeUrl('/a?utm_source=x&b=2&a=1#top', 'https://e.com/z')).toBe('https://e.com/a?a=1&b=2');
    expect(normalizeUrl('mailto:a@b.c')).toBeNull();
  });
  it('matches path patterns', () => {
    expect(matchesPattern('/docs/intro', '/docs')).toBe(true);
    expect(matchesPattern('/docs-old', '/docs')).toBe(false);
    expect(matchesPattern('/en/blog/x', '/*/blog/*')).toBe(true);
    expect(matchesPattern('/file.pdf', '*.pdf')).toBe(true);
    expect(matchesPattern('/file.pdfx', '*.pdf')).toBe(false);
  });
});

describe.skipIf(!url)('knowledge jobs', () => {
  let database: Database;
  let dbUrl: string;
  let jobs: JobSender;
  let worker: KnowledgeWorker | null = null;
  const blobs = new BlobStore({});
  /** Texts sent to the fake model, and what it does. */
  let embedded: string[] = [];
  let embed: (req: EmbedRequest) => Promise<void> = async () => {};
  const vector = (text: string) => Array.from({ length: 1536 }, (_, i) => (i === text.length % 1536 ? 1 : 0.001));

  const start = async (pageTimeoutMs?: number) => {
    worker = new KnowledgeWorker({
      db: database.db,
      boss: createWorkerBoss({ url: dbUrl, ssl: 'auto' }, () => {}),
      logger: createLogger({ level: 'info', write: (l: unknown) => void logs.push(typeof l === 'string' ? JSON.parse(l) : (l as { msg: string })) }),
      concurrency: 2,
      blobs,
      jobs,
      parse: parseDocument,
      pages: createThreadPageReader({ entry: new URL('./parse-thread.dev.mjs', import.meta.url), timeoutMs: pageTimeoutMs }),
      fetch: createSafeFetch({ allowPrivate: true }),
      openCredential: async () => ({ provider: 'openai', baseUrl: null, apiKey: 'sk' }),
      embedder: {
        async embed(req) {
          await embed(req);
          embedded.push(...req.texts);
          return { vectors: req.texts.map(vector), tokens: req.texts.length };
        },
      },
    });
    await worker.start();
  };

  beforeAll(async () => {
    const name = `aivoy_test_kb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    dbUrl = target.toString();
    await runMigrations({ url: dbUrl, ssl: 'auto' });
    await migrateQueue({ url: dbUrl, ssl: 'auto' });
    // Again, as every deploy does.
    await migrateQueue({ url: dbUrl, ssl: 'auto' });
    database = createDatabase({ url: dbUrl, ssl: 'auto' });
    jobs = new JobSender(database.db);
    // Retries without the production waits.
    await database.db.execute(sql`update pgboss.queue set retry_delay = 0, retry_backoff = false where name like 'kb.%'`);
  });
  beforeEach(() => {
    embedded = [];
    embed = async () => {};
    logs.length = 0;
  });
  afterEach(async () => {
    await worker?.stop(5_000);
    worker = null;
  });
  afterAll(async () => {
    await jobs?.stop();
    await database?.close();
  });

  async function seed(type: 'upload' | 'crawl' = 'upload', config: Record<string, unknown> = {}) {
    const { db } = database;
    const [org] = await db.insert(schema.organizations).values({ name: 'KB', webhookSigningSecret: 'x' }).returning();
    const [cred] = await db.insert(schema.providerCredentials).values({ organizationId: org!.id, provider: 'openai', label: 'k', encryptedKey: 'x', model: 'm' }).returning();
    const [collection] = await db.insert(schema.kbCollections).values({ organizationId: org!.id, name: 'Docs', embeddingCredentialId: cred!.id, embeddingModel: 'text-embedding-3-small' }).returning();
    const [source] = await db.insert(schema.kbSources).values({ organizationId: org!.id, collectionId: collection!.id, type, name: 'S', config }).returning();
    const save = (uri: string, text: string) =>
      saveDocument({ db, blobs, jobs }, { organizationId: org!.id, collectionId: collection!.id, sourceId: source!.id, uri, title: uri, mimeType: 'text/markdown' }, bytes(text));
    return { org: org!, collection: collection!, source: source!, save };
  }
  const doc = async (id: string) => (await database.db.select().from(schema.kbDocuments).where(eq(schema.kbDocuments.id, id)))[0]!;
  const chunks = (id: string) => database.db.select().from(schema.kbChunks).where(eq(schema.kbChunks.documentId, id)).orderBy(asc(schema.kbChunks.position));
  const settled = async (id: string, status: string) => expect.poll(async () => (await doc(id)).status, { timeout: 20_000, interval: 50 }).toBe(status);
  const long = (topic: string) => `${`This sentence is about ${topic} and nothing else at all. `.repeat(15)}`;

  it('turns a document into searchable chunks, and a new version pays only for what changed', async () => {
    const { save, collection } = await seed();
    await start();
    const id = await save('guide.md', `# Guide\n\n## Refunds\n\n${long('refunds')}\n\n## Shipping\n\n${long('shipping')}`);
    await settled(id, 'ready');
    expect(await doc(id)).toMatchObject({ title: 'Guide', version: 1, chunkCount: 2, error: null });
    expect((await chunks(id)).map((c) => c.headingPath)).toEqual([['Guide', 'Refunds'], ['Guide', 'Shipping']]);
    const hits = await database.db
      .select({ content: schema.kbChunks.content })
      .from(schema.kbChunks)
      .where(and(eq(schema.kbChunks.collectionId, collection.id), sql`${schema.kbChunks.search} @@ websearch_to_tsquery('english', 'refund')`));
    expect(hits).toHaveLength(1);
    expect(embedded).toHaveLength(2);

    embedded = [];
    expect(await save('guide.md', `# Guide\n\n## Refunds\n\n${long('refunds')}\n\n## Shipping\n\n${long('couriers')}`)).toBe(id);
    await expect.poll(async () => (await doc(id)).version, { timeout: 20_000 }).toBe(2);
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).toContain('couriers');
    expect(await chunks(id)).toHaveLength(2);
  });

  it('keeps the old version searchable when a new one cannot be read', async () => {
    const { save } = await seed();
    await start();
    const id = await save('a.md', `# A\n\n${long('apples')}`);
    await settled(id, 'ready');
    await save('a.md', '   ');
    await settled(id, 'failed');
    expect((await doc(id)).error).toBe('No text found in this document.');
    expect(await chunks(id)).toHaveLength(1);
  });

  it('retries a provider outage, and says so when attempts run out', async () => {
    const { save } = await seed();
    let calls = 0;
    embed = async () => {
      if (++calls <= 2) throw new ModelError('unavailable', 'upstream secret detail');
    };
    await start();
    const id = await save('a.md', `# A\n\n${long('apples')}`);
    await settled(id, 'ready');
    expect(calls).toBe(3);

    embed = async () => {
      throw new ModelError('unavailable', 'upstream secret detail');
    };
    const lost = await save('b.md', `# B\n\n${long('bananas')}`);
    await settled(lost, 'failed');
    expect((await doc(lost)).error).toBe('The embedding provider is not responding.');
    expect(logs.some((l) => l.msg === 'job.gave_up')).toBe(true);
  });

  it('does not retry a rejected API key', async () => {
    const { save } = await seed();
    let calls = 0;
    embed = async () => {
      calls++;
      throw new ModelError('auth_failed', 'bad key');
    };
    await start();
    const id = await save('a.md', `# A\n\n${long('apples')}`);
    await settled(id, 'failed');
    expect((await doc(id)).error).toContain('rejected');
    expect(calls).toBe(1);
  });

  it('discards a slow run when newer content arrived meanwhile', async () => {
    const { save } = await seed();
    let release = () => {};
    const blocked = new Promise<void>((r) => (release = r));
    let first = true;
    embed = async () => {
      if (!first) return;
      first = false;
      await blocked;
    };
    await start();
    const id = await save('a.md', `# A\n\n${long('old')}`);
    await expect.poll(() => first, { timeout: 10_000 }).toBe(false);
    await save('a.md', `# A\n\n${long('new')}`);
    await settled(id, 'ready');
    release();
    await expect.poll(() => logs.some((l) => (l as { outcome?: string }).outcome === 'superseded'), { timeout: 10_000 }).toBe(true);
    expect((await chunks(id))[0]!.content).toContain('about new');
    expect(await doc(id)).toMatchObject({ status: 'ready', version: 1 });
  });

  it('adds no job when the transaction rolls back', async () => {
    const { org, collection, source } = await seed();
    const input = { organizationId: org.id, collectionId: collection.id, sourceId: source.id, uri: 'x', title: 'x', mimeType: 'text/plain' };
    const count = async () => (await database.db.execute<{ n: number }>(sql`select count(*)::int as n from pgboss.job where name = 'kb.ingest'`))[0]!.n;
    const before = await count();
    await expect(
      saveDocument({ db: database.db, blobs, jobs }, input, bytes('x'), async () => {
        throw new Error('no');
      }),
    ).rejects.toThrow('no');
    expect(await count()).toBe(before);
  });

  it('hands the job of a dead worker to another one', async () => {
    const { save } = await seed();
    const id = await save('a.md', `# A\n\n${long('apples')}`);
    // A worker took the job and died: active, and its last heartbeat is old.
    await database.db.execute(sql`update pgboss.job set state = 'active', started_on = now() - interval '10 minutes', heartbeat_on = now() - interval '10 minutes' where name = 'kb.ingest' and data->>'documentId' = ${id}`);
    await start();
    const boss = (worker as unknown as { deps: { boss: { supervise(name: string): Promise<void> } } }).deps.boss;
    await expect
      .poll(
        async () => {
          await boss.supervise('kb.ingest');
          return (await doc(id)).status;
        },
        { timeout: 25_000, interval: 500 },
      )
      .toBe('ready');
  });

  it('measures how long the oldest job has waited, and removes files nothing uses', async () => {
    const { save } = await seed();
    const id = await save('a.md', `# A\n\n${long('apples')}`);
    await database.db.execute(sql`update pgboss.job set start_after = now() - interval '5 minutes' where name = 'kb.ingest' and state = 'created'`);
    expect(await queueLagSeconds(database.db)).toBeGreaterThanOrEqual(299);
    await start();
    await settled(id, 'ready');
    expect(await queueLagSeconds(database.db)).toBeLessThan(5);

    await database.db.delete(schema.kbDocuments).where(eq(schema.kbDocuments.id, id));
    await jobs.send(database.db, 'kb.cleanup', {});
    await expect
      .poll(async () => (await database.db.execute<{ n: number }>(sql`select count(*)::int as n from kb_blobs b where not exists (select 1 from kb_documents d where d.blob_id = b.id)`))[0]!.n, { timeout: 10_000 })
      .toBe(0);
  });

  describe('crawl', () => {
    let site: Server;
    let base: string;
    let pages: Record<string, { status?: number; type?: string; body?: string; location?: string }>;
    let requested: string[];
    beforeAll(async () => {
      site = createServer((req, res) => {
        requested.push(req.url!);
        const page = pages[req.url!] ?? { status: 404 };
        res.writeHead(page.status ?? 200, { 'Content-Type': page.type ?? 'text/html', ...(page.location ? { Location: page.location } : {}) }).end(page.body ?? '');
      });
      await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    });
    afterAll(() => void site.close());
    beforeEach(() => {
      requested = [];
    });
    const html = (title: string, links: string[] = [], head = '') => `<html><head><title>${title}</title>${head}</head><body><main><h1>${title}</h1><p>${long(title)}</p></main>${links.map((l) => `<a href="${l}">x</a>`).join('')}</body></html>`;
    const crawl = async (sourceId: string) => {
      await database.db.update(schema.kbSources).set({ lastSyncedAt: null }).where(eq(schema.kbSources.id, sourceId));
      await jobs.send(database.db, 'kb.crawl', { sourceId }, sourceId);
      const read = async () => (await database.db.select().from(schema.kbSources).where(eq(schema.kbSources.id, sourceId)))[0]!;
      await expect.poll(async () => (await read()).lastSyncedAt, { timeout: 45_000 }).not.toBeNull();
      return read();
    };
    const uris = async (sourceId: string) =>
      (await database.db.select({ uri: schema.kbDocuments.uri }).from(schema.kbDocuments).where(eq(schema.kbDocuments.sourceId, sourceId))).map((d) => d.uri.replace(base, '')).sort();

    it('follows links on the site, respects robots.txt, noindex and patterns, and updates on the next run', async () => {
      pages = {
        '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /private' },
        '/': { body: html('Home', ['/docs/a', '/docs/a#part', '/docs/b?utm_source=x', '/private/x', '/hidden', '/blog/post', '/logo.png', 'https://elsewhere.example/', '/moved']) },
        '/docs/a': { body: html('A') },
        '/docs/b': { body: html('B', ['/docs/c']) },
        '/docs/c': { body: html('C') },
        '/private/x': { body: html('Private') },
        '/hidden': { body: html('Hidden', [], '<meta name="robots" content="noindex">') },
        '/blog/post': { body: html('Post') },
        '/logo.png': { type: 'image/png', body: 'png' },
        '/moved': { status: 301, location: '/docs/a' },
      };
      const { source } = await seed('crawl', { url: base, exclude: ['/blog'] });
      await start();
      expect(await crawl(source.id)).toMatchObject({ status: 'idle', error: null });
      expect(await uris(source.id)).toEqual(['/', '/docs/a', '/docs/b', '/docs/c']);
      expect(requested).not.toContain('/private/x');
      await expect.poll(async () => (await database.db.select().from(schema.kbDocuments).where(and(eq(schema.kbDocuments.sourceId, source.id), eq(schema.kbDocuments.status, 'ready')))).length, { timeout: 20_000 }).toBe(4);

      // B is gone, C is no longer linked but still answers, A changed, and the server has a bad moment on nothing else.
      pages['/docs/b'] = { status: 404 };
      pages['/docs/a'] = { body: html('A2') };
      embedded = [];
      await crawl(source.id);
      expect(await uris(source.id)).toEqual(['/', '/docs/a', '/docs/c']);
      await expect.poll(() => embedded.length, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(embedded.every((t) => t.includes('A2'))).toBe(true);
    });

    it('keeps pages through a server error, and reads a sitemap', async () => {
      pages = {
        '/sitemap.xml': { type: 'application/xml', body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/one</loc></url><url><loc>${base}/two</loc></url></urlset>` },
        '/one': { body: html('One') },
        '/two': { body: html('Two') },
      };
      const { source } = await seed('crawl', { url: `${base}/sitemap.xml` });
      await start();
      await crawl(source.id);
      expect(await uris(source.id)).toEqual(['/one', '/two']);
      pages['/two'] = { status: 500 };
      expect((await crawl(source.id)).error).toBe('1 page(s) could not be read.');
      expect(await uris(source.id)).toEqual(['/one', '/two']);
    });

    it('gives up on a page made to exhaust the parser, and crawls the rest without blocking the process', async () => {
      pages = {
        '/': { body: html('Home', ['/deep', '/fine']) },
        '/deep': { body: '<div>'.repeat(100_000) + '<a href="/from-deep">x</a>' },
        '/fine': { body: html('Fine') },
      };
      const { source } = await seed('crawl', { url: base });
      // Reading the hostile page takes about a minute; starting a thread from source takes seconds on a busy machine.
      await start(12_000);
      let last = performance.now();
      let longest = 0;
      const beat = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 20);
      try {
        expect(await crawl(source.id)).toMatchObject({ status: 'idle', error: '1 page(s) could not be read.' });
      } finally {
        clearInterval(beat);
      }
      expect(await uris(source.id)).toEqual(['/', '/fine']);
      expect(longest).toBeLessThan(3_000);
    }, 60_000);

    it('stops at the page limit and explains a site it cannot read', async () => {
      pages = { '/': { body: html('Home', Array.from({ length: 20 }, (_, i) => `/p${i}`)) }, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`/p${i}`, { body: html(`P${i}`) }])) };
      const { source } = await seed('crawl', { url: base, maxPages: 5 });
      await start();
      await crawl(source.id);
      expect(await uris(source.id)).toHaveLength(5);
      const missing = await seed('crawl', { url: `${base}/nope` });
      expect(await crawl(missing.source.id)).toMatchObject({ status: 'failed', error: `${base}/nope answered with status 404.` });
    });
  });
});
