/**
 * The chat runtime process (ADR 0001): `docker run aivoy runtime` or
 * `pnpm --filter @aivoy/runtime dev`. Serves the v2 API and the v1
 * compatibility routes the console proxies to.
 */
import { ClientAddressSigner } from '@aivoy/net/client-address';
import { serve } from '@hono/node-server';
import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer } from '@aivoy/container';
import { announceSearchMetrics, createKnowledgeSearch } from '@aivoy/knowledge/search';
import { announceEmbeddingMetrics, createEmbedder, createGateway } from '@aivoy/llm';
import { startTelemetry } from '@aivoy/observability/telemetry';
import {
  ContextLoader,
  createBus,
  createRateLimiter,
  IdentityVerifier,
  LimitPolicy,
  Maintenance,
  RunManager,
  SessionStore,
} from '@aivoy/runtime-core';
import { announceClientAddressMetrics, createApp } from './app';
import { SessionSigner } from './session';

async function main() {
  if (!process.env.AIVOY_IN_CONTAINER) loadEnvFiles();
  const config = loadConfig({ scope: 'runtime' });
  // Runs drain before container.stop() (see shutdown below), so service stop timeouts stay short.
  const container = createContainer<'runtime'>(config, { role: 'runtime', startTelemetry, stopTimeoutMs: 10_000 });
  const { logger, database, db, keys } = container;

  // Postgres LISTEN/NOTIFY by default, Redis pub/sub when REDIS_URL is set (ADR 0002).
  const bus = createBus(config.redis?.url ?? null, database);
  container.lifecycle.add({ name: 'event-bus', required: true, start: () => bus.start(), stop: () => bus.stop(), check: () => bus.check() });
  // Same choice for rate-limit buckets: one Redis round trip per take when Redis is configured.
  const limiter = createRateLimiter(config.redis?.url ?? null, database);
  container.lifecycle.add({ name: 'rate-limiter', required: false, stop: () => limiter.stop() });
  const maintenance = new Maintenance({ database, logger, keys, retention: config.runtime.retention });
  container.lifecycle.add({ name: 'maintenance', required: false, start: async () => maintenance.start(), stop: () => maintenance.stop() });

  const loader = new ContextLoader(db, keys);
  const limitDefaults = config.runtime.limits;
  const identity = new IdentityVerifier(db, keys, Date.now, (reason) => logger.warn('identity.rejected', { reason }));

  const model = createGateway({
    onCall: (call) => {
      if (call.outcome !== 'ok') logger.warn('llm.call_failed', { ...call });
    },
  });
  const knowledge = createKnowledgeSearch({
    db,
    // A visitor is waiting: one short attempt, then keywords only.
    embedder: createEmbedder({ timeoutMs: 2_000, retry: { attempts: 0, baseMs: 0, maxMs: 0 } }),
    apiKey: (organizationId, credentialId) => loader.apiKey(organizationId, credentialId),
    onError: (error, stage) => logger.warn('knowledge.search_degraded', { stage, error }),
  });
  const manager = new RunManager({ db, bus, model, knowledge, logger, maxWallMs: config.runtime.maxRunMs, webhookAllowPrivate: config.runtime.webhookAllowPrivate });
  const app = createApp({
    bus,
    loader,
    limits: new LimitPolicy({ db, limiter, defaults: limitDefaults }),
    limitDefaults,
    identity,
    sessionStore: new SessionStore(db),
    manager,
    sessions: new SessionSigner(config.secrets.masterKey),
    sessionMaxHours: config.runtime.sessionMaxHours,
    trustProxy: config.runtime.trustProxy,
    clientAddress: new ClientAddressSigner(config.secrets.masterKey, config.secrets.previousMasterKeys),
    logger,
    health: () => container.health(),
  });

  await container.start();
  announceSearchMetrics();
  announceClientAddressMetrics();
  announceEmbeddingMetrics();
  manager.start();
  const server = serve({ fetch: app.fetch, port: config.runtime.port, hostname: '0.0.0.0' }, (info) => {
    logger.info('runtime.listening', { port: info.port, bus: bus.mode, rateLimiter: limiter.mode });
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('process.shutdown', { signal, runsInFlight: manager.inFlight });
    // 1. Stop accepting connections. Open SSE streams end with their runs.
    server.close();
    // 2. Let in-flight runs finish, then stop the rest as `shutdown`.
    await manager.drain(config.runtime.drainTimeoutMs);
    // 3. Close what is left, then the bus, database and tracing.
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    await container.stop();
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      shutdown(signal).then(
        () => process.exit(0),
        (error) => {
          logger.error('process.shutdown_failed', { error });
          process.exit(1);
        },
      );
    });
  }
}

main().catch((error) => {
  console.error(`aivoy runtime failed to start:\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
