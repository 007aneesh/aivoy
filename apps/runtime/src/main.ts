/**
 * The chat runtime process (ADR 0001): `docker run aivoy runtime` or
 * `pnpm --filter @aivoy/runtime dev`. Serves the v2 API and the v1
 * compatibility routes the console proxies to.
 */
import { serve } from '@hono/node-server';
import { loadConfig, loadEnvFiles } from '@aivoy/config';
import { createContainer } from '@aivoy/container';
import { createGateway } from '@aivoy/llm';
import { startTelemetry } from '@aivoy/observability/telemetry';
import { PostgresBus, RedisBus, RunManager } from '@aivoy/runtime-core';
import { createApp } from './app';
import { SessionSigner } from './session';

async function main() {
  if (!process.env.AIVOY_IN_CONTAINER) loadEnvFiles();
  const config = loadConfig({ scope: 'runtime' });
  // Runs drain before container.stop() (see shutdown below), so service stop timeouts stay short.
  const container = createContainer<'runtime'>(config, { role: 'runtime', startTelemetry, stopTimeoutMs: 10_000 });
  const { logger, database, db, keys } = container;

  // Postgres LISTEN/NOTIFY by default, Redis pub/sub when REDIS_URL is set (ADR 0002).
  const bus = config.redis ? new RedisBus(config.redis.url) : new PostgresBus(database);
  container.lifecycle.add({ name: 'event-bus', required: true, start: () => bus.start(), stop: () => bus.stop(), check: () => bus.check() });

  const model = createGateway({
    onCall: (call) => {
      if (call.outcome !== 'ok') logger.warn('llm.call_failed', { ...call });
    },
  });
  const manager = new RunManager({ db, bus, model, logger, maxWallMs: config.runtime.maxRunMs });
  const app = createApp({ db, keys, bus, manager, sessions: new SessionSigner(config.secrets.masterKey), logger, health: () => container.health() });

  await container.start();
  manager.start();
  const server = serve({ fetch: app.fetch, port: config.runtime.port, hostname: '0.0.0.0' }, (info) => {
    logger.info('runtime.listening', { port: info.port, bus: bus.mode });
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
