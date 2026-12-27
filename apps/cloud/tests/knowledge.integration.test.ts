import type { Database } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { ForbiddenError } from '@aivoy/core';
import { BlobStore, JobSender, migrateQueue, type DocumentDeps } from '@aivoy/knowledge';
import { ModelError, type EmbeddingPort } from '@aivoy/llm';
import { LocalKeyProvider } from '@aivoy/secrets';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 9).toString('base64') });

/** The test pool holds one connection, as on a serverless platform: work that waits on a second one hangs here. */
describe.skipIf(!TEST_DATABASE_URL)('knowledge services', () => {
  let database: Database;
  let db: Database['db'];
  let deps: DocumentDeps;
  const actors: Record<string, svc.ServiceActor> = {};
  const credentials: Record<string, string> = {};
  let answer: () => Promise<void> = async () => {};
  const embedder: EmbeddingPort = {
    async embed(req) {
      await answer();
      return { vectors: req.texts.map(() => Array(req.dimensions).fill(0.1)), tokens: 1 };
    },
  };
  const create = (actor: svc.ServiceActor, name: string, credentialId = credentials.acme!) =>
    svc.createCollection({ db, keys, embedder }, actor, { name, description: null, credentialId, embeddingModel: 'text-embedding-3-small' });
  const queued = async (name: string) => (await db.execute<{ data: Record<string, string> }>(sql`select data from pgboss.job where name = ${name} order by created_on`)).map((r) => r.data);

  beforeAll(async () => {
    database = await freshDatabase('knowledge');
    db = database.db;
    const [{ name }] = (await db.execute<{ name: string }>(sql`select current_database() as name`)) as unknown as [{ name: string }];
    const url = new URL(TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    await migrateQueue({ url: url.toString(), ssl: 'auto' });
    deps = { db, blobs: new BlobStore({}), jobs: new JobSender(db) };
    for (const org of ['acme', 'rival']) {
      const user = await svc.upsertUser(db, { provider: 'dev', subject: org, email: `${org}@example.com`, name: org });
      const created = await svc.createOrganization(db, keys, { name: org, ownerUserId: user.id, ownerLabel: org });
      actors[org] = { userId: user.id, organizationId: created.id, role: 'owner', label: org };
      credentials[org] = await svc.createCredential(db, keys, actors[org]!, { provider: 'openai', label: 'Main', apiKey: 'sk-test-0001', model: 'm', baseUrl: null });
    }
    actors.viewer = { ...actors.acme!, role: 'viewer' };
    actors.editor = { ...actors.acme!, role: 'editor' };
  }, 60_000);
  afterAll(async () => {
    await deps?.jobs.stop();
    await database?.close();
  });

  it('creates a collection only when the embedding model works', async () => {
    await expect(create(actors.viewer!, 'Docs')).rejects.toBeInstanceOf(ForbiddenError);
    answer = async () => {
      throw new ModelError('bad_request', 'x returns 768 dimensions; aivoy needs 1536');
    };
    await expect(create(actors.editor!, 'Docs')).rejects.toThrow('768 dimensions');
    answer = async () => {
      throw new ModelError('auth_failed', 'key sk-secret is wrong', { status: 401 });
    };
    await expect(create(actors.editor!, 'Docs')).rejects.toThrow('The provider rejected this credential.');
    answer = async () => {};
    const claude = await svc.createCredential(db, keys, actors.acme!, { provider: 'anthropic', label: 'Claude', apiKey: 'sk-test-0002', model: 'm', baseUrl: null });
    await expect(create(actors.editor!, 'Docs', claude)).rejects.toThrow('no embedding models');
    expect(await svc.listCollections(db, actors.viewer!)).toEqual([]);

    await create(actors.editor!, 'Docs');
    await expect(create(actors.editor!, 'Docs')).rejects.toMatchObject({ status: 409 });
    expect(await svc.listCollections(db, actors.viewer!)).toMatchObject([{ name: 'Docs', documents: 0, failed: 0 }]);
  });

  it('stores files and text with a job each, and replaces a file of the same name', async () => {
    const id = await create(actors.acme!, 'Files');
    const bytes = new TextEncoder().encode('hello');
    await expect(svc.uploadDocument(deps, actors.viewer!, id, { name: 'a.md', bytes })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(svc.uploadDocument(deps, actors.acme!, id, { name: 'a.png', bytes })).rejects.toThrow('not a supported file type');
    await expect(svc.uploadDocument(deps, actors.acme!, id, { name: 'a.md', bytes: new Uint8Array(20 * 1024 * 1024 + 1) })).rejects.toThrow('larger than 20 MB');
    const file = await svc.uploadDocument(deps, actors.acme!, id, { name: '../../a.md', bytes });
    expect(await svc.uploadDocument(deps, actors.acme!, id, { name: 'a.md', bytes })).toBe(file);
    const text = await svc.saveText(deps, actors.acme!, id, { title: 'Shipping', text: 'We ship.' });
    expect((await queued('kb.ingest')).map((d) => d.documentId)).toEqual([file, text]);
    const page = await svc.getCollection(db, actors.viewer!, id);
    expect(page.documents.map((d) => d.uri).sort()).toEqual(['Shipping', 'a.md']);
    expect(page.counts).toEqual({ total: 2, ready: 0, failed: 0, chunks: 0 });
  });

  it('adds websites, refusing internal addresses unless the instance allows them', async () => {
    const id = await create(actors.acme!, 'Sites');
    const input = { url: 'http://169.254.169.254/latest', include: [], exclude: [], maxPages: 10, resyncHours: 24 };
    await expect(svc.addWebsite({ ...deps, allowPrivate: false }, actors.acme!, id, input)).rejects.toThrow('private or reserved address');
    const site = await svc.addWebsite({ ...deps, allowPrivate: false }, actors.acme!, id, { ...input, url: 'https://example.com/docs' });
    expect((await svc.getCollection(db, actors.acme!, id)).sources.at(-1)).toMatchObject({ name: 'example.com/docs', status: 'syncing', resyncHours: 24 });
    expect(await queued('kb.crawl')).toEqual([{ sourceId: site }]);
    await svc.deleteWebsite(db, actors.acme!, site);
    await expect(svc.syncWebsite(deps, actors.acme!, site)).rejects.toMatchObject({ status: 404 });
  });

  it('never lets one organization see or change what another owns', async () => {
    const id = await create(actors.acme!, 'Private');
    const doc = await svc.saveText(deps, actors.acme!, id, { title: 'Secret', text: 'x' });
    const site = await svc.addWebsite({ ...deps, allowPrivate: false }, actors.acme!, id, { url: 'https://example.com', include: [], exclude: [], maxPages: 1, resyncHours: null });
    const rival = actors.rival!;
    const bytes = new TextEncoder().encode('x');
    const attempts: Promise<unknown>[] = [];
    for (const attempt of [
      () => svc.getCollection(db, rival, id),
      () => svc.deleteCollection(db, rival, id),
      () => svc.uploadDocument(deps, rival, id, { name: 'a.md', bytes }),
      () => svc.saveText(deps, rival, id, { title: 'x', text: 'x' }),
      () => svc.addWebsite({ ...deps, allowPrivate: false }, rival, id, { url: 'https://example.com', include: [], exclude: [], maxPages: 1, resyncHours: null }),
      () => svc.syncWebsite(deps, rival, site),
      () => svc.deleteWebsite(db, rival, site),
      () => svc.retryDocument(deps, rival, doc),
      () => svc.deleteDocument(db, rival, doc),
      () => create(rival, 'Stolen', credentials.acme!),
    ]) {
      const p = attempt();
      attempts.push(p);
      await expect(p).rejects.toMatchObject({ status: 404 });
    }
    expect(attempts).toHaveLength(10);
    expect(await svc.listCollections(db, rival)).toEqual([]);
    expect((await svc.getCollection(db, actors.acme!, id)).counts.total).toBe(1);
  });

  it('keeps a credential that a collection uses, and audits changes', async () => {
    await expect(svc.deleteCredential(db, actors.acme!, credentials.acme!)).rejects.toThrow(/knowledge collection .*"Docs".* uses this credential/);
    const [docs] = await svc.listCollections(db, actors.acme!);
    await svc.deleteCollection(db, actors.acme!, docs!.id);
    const actions = (await svc.listAudit(db, actors.acme!, { limit: 200 })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['knowledge.collection_created', 'knowledge.document_uploaded', 'knowledge.text_saved', 'knowledge.website_added', 'knowledge.website_deleted', 'knowledge.collection_deleted']));
    expect(await db.select().from(schema.kbSources).where(eq(schema.kbSources.collectionId, docs!.id))).toEqual([]);
  });

  it('keeps a collection while the draft or a live version searches it', async () => {
    const actor = actors.acme!;
    const used = await create(actor, 'Used');
    const theirs = await create(actors.rival!, 'Theirs', credentials.rival!);
    const draft = { name: 'A', greeting: null, systemPrompt: null, suggestedPrompts: [], providerCredentialId: null, avatarUrl: null, theme: {} };
    await expect(svc.saveDraft(db, actor, { ...draft, knowledge: { collectionIds: [theirs], mode: 'auto' } })).rejects.toMatchObject({ status: 404 });

    await svc.saveDraft(db, actor, { ...draft, knowledge: { collectionIds: [used], mode: 'tool' } });
    // A caller that does not know about knowledge leaves it alone.
    await svc.saveDraft(db, actor, draft);
    await expect(svc.deleteCollection(db, actor, used)).rejects.toThrow('used by the assistant draft.');
    const v1 = await svc.publish(db, actor, 'development');
    expect((await svc.draftSnapshot(db, actor.organizationId)).snapshot.knowledge).toEqual({ collectionIds: [used], mode: 'tool' });

    await svc.saveDraft(db, actor, { ...draft, knowledge: null });
    await expect(svc.deleteCollection(db, actor, used)).rejects.toThrow('the version live in Development');
    await svc.publish(db, actor, 'development');
    await svc.deleteCollection(db, actor, used);
    await expect(svc.rollback(db, actor, 'development', v1.versionId)).rejects.toThrow('collection that was deleted');
  });

  it('refuses a tool on a private address, unless the operator allows it or the tool is off', async () => {
    const editor = actors.acme!;
    const tool = { name: 'internal', description: 'x', webhookUrl: 'http://10.0.0.5:8080/admin', inputSchema: { type: 'object' }, renderAs: null, enabled: true };
    await expect(svc.createTool(db, editor, tool)).rejects.toThrow('private or reserved address');
    const id = await svc.createTool(db, editor, tool, { allowPrivate: true });
    await expect(svc.updateTool(db, editor, id, tool)).rejects.toThrow('private or reserved address');
    await svc.updateTool(db, editor, id, { ...tool, enabled: false });
    await svc.deleteTool(db, editor, id);
  });

  it("refuses a tool with the name of aivoy's own search", async () => {
    const tool = { name: 'search_knowledge', description: 'x', webhookUrl: 'https://h/x', inputSchema: {}, renderAs: null, enabled: true };
    await expect(svc.createTool(db, actors.acme!, tool)).rejects.toMatchObject({ status: 409 });
    const id = await svc.createTool(db, actors.acme!, { ...tool, name: 'other' });
    await expect(svc.updateTool(db, actors.acme!, id, tool)).rejects.toMatchObject({ status: 409 });
  });
});
