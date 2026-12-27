/** Hybrid search against real Postgres, with a fake embedding model. Skipped without TEST_DATABASE_URL. */
import { createDatabase, runMigrations, schema, type Database } from '@aivoy/db';
import type { EmbedRequest } from '@aivoy/llm';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKnowledgeSearch, EXACT_SCAN_LIMIT, fuse, RESULT_LIMITS } from './search';

const url = process.env.TEST_DATABASE_URL;

/** Meaning as a direction: texts about the same topic point the same way. */
const TOPICS = [/refund|money back/i, /\bship|deliver/i, /password|log in/i, /plan|price|cost/i];
const embedding = (text: string) => {
  const v = Array.from({ length: 1536 }, () => 0);
  TOPICS.forEach((t, i) => (v[i] = t.test(text) ? 1 : 0));
  if (!v.some(Boolean)) v[100] = 1;
  return v;
};

describe('fuse', () => {
  const row = (id: string) => ({ id, title: id, headingPath: [], url: null, content: id, tokens: 1, contentHash: id });
  it('puts a passage both rankings like above one that only leads in one, and drops unrelated ones', () => {
    const vector = { rows: ['a', 'b', 'c'].map(row), relevant: new Set(['a', 'b']) };
    const keyword = { rows: ['d', 'b'].map(row), relevant: new Set(['d']) };
    expect(fuse([vector, keyword]).map((r) => r.id)).toEqual(['b', 'a', 'd']);
  });
});

describe.skipIf(!url)('knowledge search', () => {
  let database: Database;
  let asked: EmbedRequest[] = [];
  let failing: string | null = null;
  const errors: string[] = [];
  const search = () =>
    createKnowledgeSearch({
      db: database.db,
      apiKey: async (_org, id) => `key-${id}`,
      embedder: {
        async embed(req) {
          asked.push(req);
          if (req.model.model === failing) throw new Error('provider down');
          return { vectors: req.texts.map(embedding), tokens: 1 };
        },
      },
      onError: (_e, stage) => void errors.push(stage),
    });

  beforeAll(async () => {
    const name = `aivoy_test_search_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    await admin.end();
    const target = new URL(url!);
    target.pathname = `/${name}`;
    await runMigrations({ url: target.toString(), ssl: 'auto' });
    // One connection: a search that held two would never finish.
    database = createDatabase({ url: target.toString(), ssl: 'auto', poolMax: 1 });
  });
  afterAll(() => database?.close());
  beforeEach(() => {
    asked = [];
    failing = null;
    errors.length = 0;
  });

  async function organization() {
    const { db } = database;
    const [org] = await db.insert(schema.organizations).values({ name: 'S', webhookSigningSecret: 'x' }).returning();
    const [cred] = await db.insert(schema.providerCredentials).values({ organizationId: org!.id, provider: 'openai', label: 'k', encryptedKey: 'x', model: 'm' }).returning();
    let n = 0;
    const collection = async (texts: (string | { title: string; text: string; type?: 'crawl'; uri?: string; tokens?: number })[], model = 'text-embedding-3-small') => {
      const [c] = await db.insert(schema.kbCollections).values({ organizationId: org!.id, name: `C${n++}`, embeddingCredentialId: cred!.id, embeddingModel: model }).returning();
      for (const t of texts) {
        const d = typeof t === 'string' ? { title: t.slice(0, 12), text: t } : t;
        const type = ('type' in d && d.type) || 'text';
        const [s] = await db.insert(schema.kbSources).values({ organizationId: org!.id, collectionId: c!.id, type, name: 's' }).returning();
        const [doc] = await db.insert(schema.kbDocuments).values({ organizationId: org!.id, collectionId: c!.id, sourceId: s!.id, uri: ('uri' in d && d.uri) || `u${n++}`, title: d.title, mimeType: 'text/plain', status: 'ready', chunkCount: 1 }).returning();
        await db.insert(schema.kbChunks).values({
          organizationId: org!.id, collectionId: c!.id, documentId: doc!.id, position: 0, headingPath: ['Help', d.title], content: d.text, contentHash: `h${n++}`,
          tokens: ('tokens' in d && d.tokens) || 20, embedding: embedding(d.text), search: sql`to_tsvector('english', ${d.text})` as never,
        });
      }
      return c!.id;
    };
    return { id: org!.id, collection };
  }

  it('finds by meaning what shares no words, and by words what the vector misses', async () => {
    const org = await organization();
    const c = await org.collection(['You get your money back within 14 days.', 'Error code ZX-4410 means the sensor is unplugged.', 'We deliver on weekdays.']);
    const refund = await search().search({ organizationId: org.id, collectionIds: [c], query: 'Can I have a refund?' });
    expect(refund.outcome).toBe('ok');
    expect(refund.passages.map((p) => p.content)).toEqual(['You get your money back within 14 days.']);
    expect(asked[0]).toMatchObject({ purpose: 'query', dimensions: 1536, model: { apiKey: expect.stringMatching(/^key-/), model: 'text-embedding-3-small' } });

    // "password" points the vector at another topic; only the words lead to the code.
    const code = await search().search({ organizationId: org.id, collectionIds: [c], query: 'sensor code ZX-4410 password' });
    expect(code.passages.map((p) => p.content)).toEqual(['Error code ZX-4410 means the sensor is unplugged.']);
  });

  it('says when nothing is related, even if a common word matches', async () => {
    const org = await organization();
    const c = await org.collection(['We deliver on weekdays in the whole country.']);
    const r = await search().search({ organizationId: org.id, collectionIds: [c], query: 'Which country won the football world championship?' });
    expect(r).toEqual({ outcome: 'nothing_found', passages: [] });
    expect(await search().search({ organizationId: org.id, collectionIds: [], query: 'x' })).toEqual({ outcome: 'nothing_found', passages: [] });
  });

  it('uses the previous message to understand a follow-up', async () => {
    const org = await organization();
    const c = await org.collection(['The Pro plan is 20 dollars.', 'We deliver on weekdays.']);
    const alone = await search().search({ organizationId: org.id, collectionIds: [c], query: 'how much is it?' });
    expect(alone.outcome).toBe('nothing_found');
    const r = await search().search({ organizationId: org.id, collectionIds: [c], query: 'how much is it?', context: 'Tell me about the Pro plan' });
    expect(r.passages[0]!.content).toBe('The Pro plan is 20 dollars.');
  });

  it('keeps a new topic in front after a change of subject', async () => {
    const org = await organization();
    const c = await org.collection(['Forgot your password? Log in with a link.', ...Array.from({ length: 10 }, (_, i) => `We deliver parcels with courier number ${i}.`)]);
    const r = await search().search({ organizationId: org.id, collectionIds: [c], query: 'I lost my password', context: 'Which courier will deliver my parcels, and what is the courier number?' });
    expect(r.passages[0]!.content).toBe('Forgot your password? Log in with a link.');
    // Both texts go in one call.
    expect(asked.map((a) => a.texts.length)).toEqual([2]);
  });

  it("never returns another organization's passages, whatever ids it is given", async () => {
    const [a, b] = [await organization(), await organization()];
    const secret = await b.collection(['Refund secret of B.']);
    expect(await search().search({ organizationId: a.id, collectionIds: [secret], query: 'refund secret' })).toEqual({ outcome: 'nothing_found', passages: [] });
    expect(asked).toEqual([]);
  });

  it('mixes collections with different models, and goes on with keywords when one model is down', async () => {
    const org = await organization();
    const one = await org.collection(['Your money back in 14 days.']);
    const two = await org.collection(['Refund requests go to billing.'], 'other-model');
    const both = { organizationId: org.id, collectionIds: [one, two], query: 'refund requests' };
    expect((await search().search(both)).passages).toHaveLength(2);
    expect(asked.map((a) => a.model.model).sort()).toEqual(['other-model', 'text-embedding-3-small']);

    failing = 'text-embedding-3-small';
    const r = await search().search(both);
    expect(r.outcome).toBe('keywords_only');
    expect(r.passages.map((p) => p.content)).toEqual(['Refund requests go to billing.']);
    expect(errors).toEqual(['embedding']);
  });

  it('links crawled pages only, keeps headings, skips repeats, and stops at the size limits', async () => {
    const org = await organization();
    const c = await org.collection([
      { title: 'Page', text: 'Refund page.', type: 'crawl', uri: 'https://e.com/refunds' },
      { title: 'Bad', text: 'Refund bad link.', type: 'crawl', uri: 'javascript:alert(1)' },
      { title: 'File', text: 'Refund file.', uri: 'refunds.pdf' },
      { title: 'Copy', text: 'Refund file.', uri: 'copy.pdf' },
      ...Array.from({ length: 12 }, (_, i) => ({ title: `L${i}`, text: `Refund rule ${i}.`, tokens: 700 })),
    ]);
    const { passages } = await search().search({ organizationId: org.id, collectionIds: [c], query: 'refund' });
    expect(passages.length).toBeLessThanOrEqual(RESULT_LIMITS.passages);
    expect(passages.reduce((n, p) => n + p.tokens, 0)).toBeLessThanOrEqual(RESULT_LIMITS.tokens);
    expect(new Set(passages.map((p) => p.content)).size).toBe(passages.length);
    const small = await org.collection([
      { title: 'Page', text: 'Refund page.', type: 'crawl', uri: 'https://e.com/refunds' },
      { title: 'Bad', text: 'Refund bad link.', type: 'crawl', uri: 'javascript:alert(1)' },
      { title: 'File', text: 'Refund file.', uri: 'refunds.pdf' },
    ]);
    const r = await search().search({ organizationId: org.id, collectionIds: [small], query: 'refund' });
    expect(Object.fromEntries(r.passages.map((p) => [p.title, p.url]))).toEqual({ Page: 'https://e.com/refunds', Bad: null, File: null });
    expect(r.passages.find((p) => p.title === 'Page')!.headingPath).toEqual(['Help', 'Page']);
  });

  it('finds the same through the index as through the exact scan', async () => {
    const org = await organization();
    const c = await org.collection(['Your money back in 14 days.', 'We deliver on weekdays.']);
    const exact = await search().search({ organizationId: org.id, collectionIds: [c], query: 'refund' });
    await database.db.execute(sql`update kb_documents set chunk_count = ${EXACT_SCAN_LIMIT} where collection_id = ${c}`);
    expect(await search().search({ organizationId: org.id, collectionIds: [c], query: 'refund' })).toEqual(exact);
    expect(exact.passages).toHaveLength(1);
  });

  it('survives any question text, and fails loudly when the database cannot answer', async () => {
    const org = await organization();
    const c = await org.collection(['Refund.']);
    for (const query of ["'; drop table kb_chunks; --", '& | ! ( :* <->', 'https://a.b/c?x=1&y=2', 'the of and', '返金はできますか']) {
      await expect(search().search({ organizationId: org.id, collectionIds: [c], query })).resolves.toBeDefined();
    }
    await expect(search().search({ organizationId: org.id, collectionIds: ['not-a-uuid'], query: 'refund' })).rejects.toThrow();
    expect(errors).toEqual(['database']);
  });
});
