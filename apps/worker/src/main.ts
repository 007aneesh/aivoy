/**
 * The background job process (docs/architecture/m5-plan.md): `docker run
 * aivoy worker` or `pnpm --filter @aivoy/worker dev`. Ingests documents and
 * crawls websites. Run as many as needed; jobs are shared between them.
 */
import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer, installShutdownHandlers } from '@aivoy/container';
import { BlobStore, JobSender } from '@aivoy/knowledge';
import { createSafeFetch, createThreadPageReader, createThreadParser, createWorkerBoss, KnowledgeWorker } from '@aivoy/knowledge/worker';
import { createEmbedder } from '@aivoy/llm';
import { startTelemetry } from '@aivoy/observability/telemetry';
import { openCredential } from '@aivoy/runtime-core';
import { createHealthServer } from './health';

async function main() {
  if (!process.env.AIVOY_IN_CONTAINER) loadEnvFiles();
  const config = loadConfig({ scope: 'worker' });
  // Running jobs may finish before their service stops, so its stop timeout covers the drain.
  const telemetry: typeof startTelemetry = (c, attributes) => startTelemetry({ ...c, metricsPort: config.worker.metricsPort ?? c.metricsPort }, attributes);
  const container = createContainer<'worker'>(config, { role: 'worker', startTelemetry: telemetry, stopTimeoutMs: config.worker.drainTimeoutMs + 5_000 });
  const { logger, db, keys } = container;

  const jobs = new JobSender(db);
  const fromSource = import.meta.url.endsWith('.ts');
  const entry = new URL(fromSource ? '../../../packages/knowledge/src/parse-thread.dev.mjs' : './parse-thread.mjs', import.meta.url);
  const worker = new KnowledgeWorker({
    db,
    logger,
    jobs,
    concurrency: config.worker.concurrency,
    boss: createWorkerBoss(config.database, (error) => logger.error('queue.error', { error })),
    blobs: new BlobStore(config.storage),
    parse: createThreadParser({ entry }),
    pages: createThreadPageReader({ entry }),
    fetch: createSafeFetch({ allowPrivate: config.worker.crawlAllowPrivate }),
    embedder: createEmbedder(),
    openCredential: async (organizationId, credentialId) => {
      const opened = await openCredential(db, keys, organizationId, credentialId);
      return opened && { provider: opened.credential.provider, baseUrl: opened.credential.baseUrl, apiKey: opened.apiKey };
    },
  });
  container.lifecycle.add({ name: 'job-sender', required: false, stop: () => jobs.stop() });
  container.lifecycle.add({ name: 'knowledge-jobs', required: true, start: () => worker.start(), stop: () => worker.stop(config.worker.drainTimeoutMs) });
  const health = createHealthServer(() => container.health());
  container.lifecycle.add({
    name: 'health-server',
    required: false,
    start: () => new Promise<void>((resolve, reject) => health.once('error', reject).listen(config.worker.port, '0.0.0.0', resolve)),
    stop: () => new Promise<void>((resolve) => health.close(() => resolve())),
  });

  installShutdownHandlers(container);
  await container.start();
  logger.info('worker.started', { port: config.worker.port, concurrency: config.worker.concurrency, storage: config.storage.s3 ? 's3' : 'postgres' });
}

main().catch((error) => {
  console.error(`aivoy worker failed to start:\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
