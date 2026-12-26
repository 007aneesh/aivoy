import { schema, type Db } from '@aivoy/db';
import { announceEmbeddingMetrics } from '@aivoy/llm';
import type { Logger } from '@aivoy/observability';
import { lazyMeter } from '@aivoy/observability/metrics';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { JobWithMetadata, PgBoss } from 'pg-boss';
import { crawlSource, type CrawlDeps } from './crawl';
import { ingestDocument, isRetryable, publicMessage, type IngestDeps } from './ingest';
import { DEAD_QUEUE, queueLagSeconds, type JobName, type Jobs } from './queue';

export { createThreadPageReader, createThreadParser } from './parser';
export { createWorkerBoss } from './queue';
export { createSafeFetch } from './safe-fetch';

const meter = lazyMeter('aivoy.worker');
const jobRuns = meter.createCounter('aivoy.kb.jobs', { description: 'Knowledge job attempts, by job and outcome' });
const jobDuration = meter.createHistogram('aivoy.kb.job_duration_ms', { description: 'Knowledge job duration', unit: 'ms' });
const documents = meter.createCounter('aivoy.kb.documents', { description: 'Documents finished, by outcome' });
const lag = meter.createUpDownCounter('aivoy.kb.queue_lag_seconds', { description: 'Age of the oldest job waiting to start' });

export interface KnowledgeWorkerDeps extends IngestDeps, CrawlDeps {
  boss: PgBoss;
  logger: Logger;
  concurrency: number;
}

/** Runs the knowledge jobs of `queue.ts` in this process. */
export class KnowledgeWorker {
  private lagTimer: ReturnType<typeof setInterval> | null = null;
  private lastLag = 0;

  constructor(private readonly deps: KnowledgeWorkerDeps) {}

  async start(): Promise<void> {
    const { boss, concurrency } = this.deps;
    await boss.start();
    announceEmbeddingMetrics();
    await this.work('kb.ingest', concurrency, (data, signal) => this.ingest(data.documentId, signal));
    await this.work('kb.crawl', 2, (data, signal) => this.crawl(data.sourceId, signal));
    await this.work('kb.resync', 1, () => this.resync());
    await this.work('kb.cleanup', 1, () => this.cleanup());
    await boss.work(DEAD_QUEUE, async ([job]) => this.giveUp((job!.data ?? {}) as Partial<Jobs['kb.ingest'] & Jobs['kb.crawl']>));
    const measure = () => void this.measureLag();
    measure();
    this.lagTimer = setInterval(measure, 30_000);
    this.lagTimer.unref();
  }

  /** Stops taking jobs and waits for running ones. What is unfinished after `timeoutMs` goes back to the queue. */
  async stop(timeoutMs: number): Promise<void> {
    if (this.lagTimer) clearInterval(this.lagTimer);
    await this.deps.boss.stop({ graceful: true, timeout: Math.max(1_000, timeoutMs) });
  }

  private async work<N extends JobName>(name: N, concurrency: number, run: (data: Jobs[N], signal: AbortSignal) => Promise<string>): Promise<void> {
    // Zeros first: an alert on `increase()` misses a count whose first sample is already 1.
    for (const outcome of ['ok', 'failed']) jobRuns.add(0, { job: name, outcome });
    await this.deps.boss.work(name, { includeMetadata: true, localConcurrency: concurrency, pollingIntervalSeconds: 1 }, async ([job]: JobWithMetadata<Jobs[N]>[]) => {
      const started = Date.now();
      const { id, data, retryCount } = job!;
      const log = { job: name, jobId: id, ...data, attempt: retryCount + 1 };
      try {
        const outcome = await run(data, job!.signal);
        jobRuns.add(1, { job: name, outcome: 'ok' });
        this.deps.logger.info('job.completed', { ...log, outcome, durationMs: Date.now() - started });
      } catch (error) {
        jobRuns.add(1, { job: name, outcome: 'failed' });
        this.deps.logger.error('job.failed', { ...log, error });
        throw error;
      } finally {
        jobDuration.record(Date.now() - started, { job: name });
      }
    });
  }

  private async ingest(documentId: string, signal: AbortSignal): Promise<string> {
    try {
      const outcome = await ingestDocument(this.deps, documentId, signal);
      if (outcome === 'ready') documents.add(1, { outcome });
      return outcome;
    } catch (error) {
      const message = publicMessage(error);
      if (isRetryable(error)) {
        await this.setDocument(documentId, { status: 'pending', error: `${message} Trying again.` });
        throw error;
      }
      this.deps.logger.warn('document.rejected', { documentId, error });
      await this.setDocument(documentId, { status: 'failed', error: message });
      documents.add(1, { outcome: 'rejected' });
      return 'rejected';
    }
  }

  private async crawl(sourceId: string, signal: AbortSignal): Promise<string> {
    const { db } = this.deps;
    const [source] = await db.update(schema.kbSources).set({ status: 'syncing', error: null }).where(eq(schema.kbSources.id, sourceId)).returning();
    if (!source) return 'gone';
    try {
      const report = await crawlSource(this.deps, source, signal);
      const failed = report.failed ? `${report.failed} page(s) could not be read.` : null;
      await this.setSource(sourceId, { status: 'idle', error: failed, lastSyncedAt: new Date() });
      this.deps.logger.info('crawl.completed', { sourceId, ...report });
      return 'ok';
    } catch (error) {
      if (isRetryable(error)) {
        await this.setSource(sourceId, { error: 'The website did not answer. Trying again.' });
        throw error;
      }
      this.deps.logger.warn('crawl.rejected', { sourceId, error });
      // Counts as a sync, so a broken site waits for its next turn instead of being tried every ten minutes.
      await this.setSource(sourceId, { status: 'failed', error: publicMessage(error), lastSyncedAt: new Date() });
      return 'rejected';
    }
  }

  /** Queues crawls that are due. */
  private async resync(): Promise<string> {
    const { db, jobs } = this.deps;
    const due = await db
      .select({ id: schema.kbSources.id })
      .from(schema.kbSources)
      .where(and(eq(schema.kbSources.type, 'crawl'), sql`${schema.kbSources.status} <> 'syncing'`, sql`${schema.kbSources.lastSyncedAt} < now() - make_interval(hours => ${schema.kbSources.resyncHours})`))
      .limit(1_000);
    for (const { id } of due) await jobs.send(db, 'kb.crawl', { sourceId: id }, id);
    return `queued ${due.length}`;
  }

  /** Deletes files no document uses any more: replaced versions and deleted documents. */
  private async cleanup(): Promise<string> {
    const { db, blobs } = this.deps;
    let removed = 0;
    for (;;) {
      const orphans = await db
        .select({ id: schema.kbBlobs.id, storage: schema.kbBlobs.storage, storageKey: schema.kbBlobs.storageKey, organizationId: schema.kbBlobs.organizationId, sha256: schema.kbBlobs.sha256, sizeBytes: schema.kbBlobs.sizeBytes })
        .from(schema.kbBlobs)
        .where(sql`not exists (select 1 from ${schema.kbDocuments} where ${schema.kbDocuments.blobId} = ${schema.kbBlobs.id})`)
        .limit(100);
      if (!orphans.length) return `removed ${removed}`;
      for (const blob of orphans) await blobs.discard(blob);
      await db.delete(schema.kbBlobs).where(inArray(schema.kbBlobs.id, orphans.map((o) => o.id)));
      removed += orphans.length;
    }
  }

  /** A job ran out of attempts, or its worker died on the last one. */
  private async giveUp(data: Partial<Jobs['kb.ingest'] & Jobs['kb.crawl']>): Promise<void> {
    const reason = (column: typeof schema.kbDocuments.error | typeof schema.kbSources.error) => sql`coalesce(replace(${column}, ' Trying again.', ''), 'Processing stopped unexpectedly.')`;
    if (data.documentId) {
      const rows = await this.deps.db
        .update(schema.kbDocuments)
        .set({ status: 'failed', error: reason(schema.kbDocuments.error), updatedAt: new Date() })
        .where(and(eq(schema.kbDocuments.id, data.documentId), inArray(schema.kbDocuments.status, ['pending', 'processing'])))
        .returning({ id: schema.kbDocuments.id });
      if (rows.length) documents.add(1, { outcome: 'failed' });
    }
    if (data.sourceId) await this.setSource(data.sourceId, { status: 'failed', error: reason(schema.kbSources.error), lastSyncedAt: new Date() });
    this.deps.logger.error('job.gave_up', { ...data });
  }

  private setDocument(id: string, set: Partial<typeof schema.kbDocuments.$inferInsert>) {
    return this.deps.db.update(schema.kbDocuments).set({ ...set, updatedAt: new Date() }).where(eq(schema.kbDocuments.id, id));
  }

  private setSource(id: string, set: Parameters<ReturnType<Db['update']>['set']>[0]) {
    return this.deps.db.update(schema.kbSources).set(set as never).where(eq(schema.kbSources.id, id));
  }

  private async measureLag(): Promise<void> {
    try {
      const seconds = await queueLagSeconds(this.deps.db);
      // An up/down counter reports the sum of its changes, so adding the difference makes it a gauge.
      lag.add(seconds - this.lastLag);
      this.lastLag = seconds;
    } catch (error) {
      this.deps.logger.warn('queue.lag_unknown', { error });
    }
  }
}
