import { EMBEDDING_DIMENSIONS } from '@aivoy/db/schema';
import { schema, type Db } from '@aivoy/db';
import type { EmbeddingPort, ModelRef } from '@aivoy/llm';
import { lazyMeter } from '@aivoy/observability/metrics';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { MAX_COLLECTIONS } from './limits';

/** What one search returns at most. */
export const RESULT_LIMITS = { passages: 8, tokens: 4_000 };

/** Best passages taken from each ranking before they are merged. */
const CANDIDATES = 30;
/** The usual reciprocal rank fusion constant: a first place is worth little more than a second. */
const RRF_K = 60;
/** A stuck query must not hold up an answer. */
const STATEMENT_TIMEOUT_MS = 3_000;

/**
 * Up to this many passages are compared one by one, which finds the true
 * nearest ones. Above it the HNSW index is faster and nearly as good
 * (measured in docs/architecture/m5-plan.md).
 */
export const EXACT_SCAN_LIMIT = 10_000;

/**
 * Cosine similarity below which a passage counts as unrelated. Scales differ
 * between models. Deliberately low: these only remove clear misses, until
 * labelled questions (M5c) can tune them.
 */
const MIN_SIMILARITY: Record<string, number> = { 'text-embedding-ada-002': 0.7, 'gemini-embedding-001': 0.5 };
const DEFAULT_MIN_SIMILARITY = 0.2;

export interface Passage {
  /** The chunk's id. */
  id: string;
  title: string;
  /** Headings above the passage, outermost first. */
  headingPath: string[];
  /** The page address, for crawled pages only. */
  url: string | null;
  content: string;
  tokens: number;
}

export interface SearchRequest {
  organizationId: string;
  collectionIds: string[];
  /** What the visitor asked. */
  query: string;
  /** Earlier text that says what a short follow-up is about. */
  context?: string;
  signal?: AbortSignal;
}

export interface SearchResult {
  /** `keywords_only`: the query could not be embedded, so only the full-text half ran. */
  outcome: 'ok' | 'nothing_found' | 'keywords_only';
  /** Best first. */
  passages: Passage[];
}

export interface KnowledgeSearchDeps {
  db: Db;
  embedder: EmbeddingPort;
  /** The decrypted API key of an organization's credential, or null when it is gone. */
  apiKey(organizationId: string, credentialId: string): Promise<string | null>;
  onError?: (error: unknown, stage: 'embedding' | 'database') => void;
}

const meter = lazyMeter('aivoy.knowledge');
const searches = meter.createCounter('aivoy.knowledge.searches', { description: 'Knowledge searches by outcome' });
const duration = meter.createHistogram('aivoy.knowledge.search_ms', { description: 'Knowledge search time by stage', unit: 'ms' });

/** Reports zeros for the outcomes an alert watches (see `announceModelMetrics`). Call it once telemetry runs. */
export function announceSearchMetrics(): void {
  for (const outcome of ['ok', 'nothing_found', 'keywords_only', 'failed']) searches.add(0, { outcome });
}

interface Collection {
  id: string;
  model: Omit<ModelRef, 'apiKey'>;
  chunks: number;
}
type Row = Passage & { contentHash: string };
interface Ranking {
  rows: Row[];
  /** Passages in this ranking that are related enough to show the model. */
  relevant: Set<string>;
}

/**
 * Hybrid search (v2.md §11.4): vector and full-text rankings merged with
 * reciprocal rank fusion. Ranks, unlike scores, can be compared across
 * embedding models. Throws only when the database cannot answer.
 */
export function createKnowledgeSearch(deps: KnowledgeSearchDeps) {
  const { db } = deps;

  async function collections(req: SearchRequest): Promise<Collection[]> {
    const ids = req.collectionIds.slice(0, MAX_COLLECTIONS);
    if (!ids.length) return [];
    const rows = await db
      .select({
        id: schema.kbCollections.id,
        model: schema.kbCollections.embeddingModel,
        credentialId: schema.kbCollections.embeddingCredentialId,
        provider: schema.providerCredentials.provider,
        baseUrl: schema.providerCredentials.baseUrl,
        chunks: sql<number>`(select coalesce(sum(d.chunk_count), 0)::int from kb_documents d where d.collection_id = ${schema.kbCollections.id})`,
      })
      .from(schema.kbCollections)
      .innerJoin(schema.providerCredentials, eq(schema.providerCredentials.id, schema.kbCollections.embeddingCredentialId))
      .where(and(eq(schema.kbCollections.organizationId, req.organizationId), inArray(schema.kbCollections.id, ids)));
    return rows.map(({ id, chunks, ...model }) => ({ id, chunks, model }));
  }

  /** A vector per search text for each embedding model, or null for a model that did not answer. */
  async function embed(found: Collection[], req: SearchRequest): Promise<{ collections: Collection[]; vectors: number[][] | null }[]> {
    const byModel = new Map<string, Collection[]>();
    for (const c of found) {
      const key = `${c.model.credentialId}\n${c.model.model}`;
      byModel.set(key, [...(byModel.get(key) ?? []), c]);
    }
    return Promise.all(
      [...byModel.values()].map(async (group) => {
        const { model } = group[0]!;
        try {
          const apiKey = await deps.apiKey(req.organizationId, model.credentialId);
          if (apiKey === null) throw new Error('the embedding credential no longer exists');
          const { vectors } = await deps.embedder.embed({ model: { ...model, apiKey }, texts: searchTexts(req), purpose: 'query', dimensions: EMBEDDING_DIMENSIONS, signal: req.signal });
          return { collections: group, vectors };
        } catch (error) {
          req.signal?.throwIfAborted();
          deps.onError?.(error, 'embedding');
          return { collections: group, vectors: null };
        }
      }),
    );
  }

  async function run(req: SearchRequest): Promise<SearchResult> {
    const found = (await collections(req)).filter((c) => c.chunks > 0);
    if (!found.length) return { outcome: 'nothing_found', passages: [] };
    const embedStarted = performance.now();
    const groups = await embed(found, req);
    duration.record(performance.now() - embedStarted, { stage: 'embedding' });

    // One transaction, so a search holds one connection, and its settings end with it.
    const queryStarted = performance.now();
    const rankings = await db.transaction(
      async (tx) => {
        await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}; set local hnsw.iterative_scan = relaxed_order; set local hnsw.ef_search = 100`));
        const out: Ranking[] = [];
        for (const g of groups) for (const vector of g.vectors ?? []) out.push(await byVector(tx as unknown as Db, req.organizationId, g.collections, vector));
        const texts = searchTexts(req);
        for (const text of texts) out.push(await byKeyword(tx as unknown as Db, req.organizationId, found.map((c) => c.id), text, texts.length === 1));
        return out;
      },
      { accessMode: 'read only' },
    );
    duration.record(performance.now() - queryStarted, { stage: 'database' });

    const passages = pick(fuse(rankings));
    if (groups.some((g) => !g.vectors)) return { outcome: 'keywords_only', passages };
    return { outcome: passages.length ? 'ok' : 'nothing_found', passages };
  }

  return {
    async search(req: SearchRequest): Promise<SearchResult> {
      try {
        const result = await run(req);
        searches.add(1, { outcome: result.outcome });
        return result;
      } catch (error) {
        if (!req.signal?.aborted) {
          searches.add(1, { outcome: 'failed' });
          deps.onError?.(error, 'database');
        }
        throw error;
      }
    },
  };
}

export type KnowledgeSearch = ReturnType<typeof createKnowledgeSearch>;

/**
 * The question by itself, and together with what came before it. The second
 * finds what a follow-up means; the first keeps a change of topic from
 * drowning in the old one.
 */
const searchTexts = (req: SearchRequest) => (req.context ? [req.query, `${req.context}\n${req.query}`] : [req.query]);

/** Every query names the organization too, so a wrong collection id can never reach another tenant's text. */
const within = (organizationId: string, ids: string[]) => sql`c.organization_id = ${organizationId} and c.collection_id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`;

const COLUMNS = sql`c.id, c.content, c.content_hash as "contentHash", c.tokens, c.heading_path as "headingPath", d.title, case when s.type = 'crawl' then d.uri end as url`;
const JOINS = sql`join kb_documents d on d.id = c.document_id join kb_sources s on s.id = d.source_id`;

async function byVector(db: Db, organizationId: string, collections: Collection[], vector: number[]): Promise<Ranking> {
  const query = sql`${JSON.stringify(vector)}::vector`;
  const exact = collections.reduce((n, c) => n + c.chunks, 0) <= EXACT_SCAN_LIMIT;
  // Adding zero makes the order an expression the HNSW index does not serve.
  const order: SQL = exact ? sql`(c.embedding <=> ${query}) + 0` : sql`c.embedding <=> ${query}`;
  const rows = (await db.execute(sql`
    with nearest as materialized (
      select c.id, c.embedding <=> ${query} as distance from kb_chunks c
      where ${within(organizationId, collections.map((c) => c.id))}
      order by ${order} limit ${CANDIDATES}
    )
    select ${COLUMNS}, n.distance from nearest n join kb_chunks c on c.id = n.id ${JOINS} order by n.distance, c.id`)) as unknown as (Row & { distance: number })[];
  const floor = MIN_SIMILARITY[collections[0]!.model.model] ?? DEFAULT_MIN_SIMILARITY;
  return { rows, relevant: new Set(rows.filter((r) => 1 - r.distance >= floor).map((r) => r.id)) };
}

/**
 * Full-text half. Ranks passages with any of the words, because a visitor's
 * question rarely has all of its words in one passage, but calls a passage
 * relevant only when it has at least half of them, and at least two unless
 * `oneWordCounts`: the one word left of "how much is it?" says nothing.
 */
async function byKeyword(db: Db, organizationId: string, ids: string[], text: string, oneWordCounts: boolean): Promise<Ranking> {
  const rows = (await db.execute(sql`
    with words as (
      select tsvector_to_array(to_tsvector('english', ${text})) as list, replace(plainto_tsquery('english', ${text})::text, '&', '|')::tsquery as any_word
    ),
    best as materialized (
      select c.id, ts_rank_cd(c.search, w.any_word) as rank from kb_chunks c, words w
      where ${within(organizationId, ids)} and c.search @@ w.any_word
      order by rank desc, c.id limit ${CANDIDATES}
    )
    select ${COLUMNS}, cardinality(w.list) as total,
      (select count(*)::int from unnest(w.list) x where x = any(tsvector_to_array(c.search))) as hits
    from best b join kb_chunks c on c.id = b.id cross join words w ${JOINS} order by b.rank desc, c.id`)) as unknown as (Row & { total: number; hits: number })[];
  return {
    rows,
    relevant: new Set(rows.filter((r) => r.hits * 2 >= r.total && (r.hits >= 2 || (oneWordCounts && r.total === 1))).map((r) => r.id)),
  };
}

/** Reciprocal rank fusion. A passage stays when any ranking calls it relevant. */
export function fuse(rankings: Ranking[]): Row[] {
  const scores = new Map<string, { row: Row; score: number }>();
  for (const { rows } of rankings) {
    rows.forEach((row, i) => {
      const seen = scores.get(row.id);
      scores.set(row.id, { row, score: (seen?.score ?? 0) + 1 / (RRF_K + i + 1) });
    });
  }
  return [...scores.values()]
    .filter(({ row }) => rankings.some((r) => r.relevant.has(row.id)))
    .sort((a, b) => b.score - a.score || (a.row.id < b.row.id ? -1 : 1))
    .map((s) => s.row);
}

/** The best passages that fit, without repeats of the same text. */
function pick(rows: Row[]): Passage[] {
  const out: Passage[] = [];
  const texts = new Set<string>();
  let tokens = 0;
  for (const { id, title, headingPath, url, content, tokens: size } of rows) {
    if (out.length === RESULT_LIMITS.passages) break;
    if (texts.has(content) || tokens + size > RESULT_LIMITS.tokens) continue;
    texts.add(content);
    tokens += size;
    out.push({ id, title, headingPath, url: url && /^https?:\/\//i.test(url) ? url : null, content, tokens: size });
  }
  return out;
}
