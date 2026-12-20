import type { HealthReport } from '@aivoy/container';
import type { Db } from '@aivoy/db';
import type { Logger } from '@aivoy/observability';
import type { EventBus, RunManager } from '@aivoy/runtime-core';
import type { KeyProvider } from '@aivoy/secrets';
import { Hono } from 'hono';
import { errorBody } from './http';
import { v1Routes } from './routes/v1';
import { v2Routes } from './routes/v2';
import type { SessionSigner } from './session';

export interface RuntimeDeps {
  db: Db;
  keys: KeyProvider;
  bus: EventBus;
  manager: RunManager;
  sessions: SessionSigner;
  logger: Logger;
  health(): Promise<HealthReport>;
  /** SSE comment interval that keeps proxies from closing idle streams. */
  keepAliveMs?: number;
}

/** The runtime's HTTP surface. Built from injected services, so tests drive it with `app.request()`. */
export function createApp(deps: RuntimeDeps) {
  const stream = { store: deps.manager.store, bus: deps.bus, logger: deps.logger, keepAliveMs: deps.keepAliveMs ?? 15_000 };
  const app = new Hono();

  /** Liveness: the process is up and serving. Touches no dependency. */
  app.get('/api/live', (c) => c.json({ status: 'ok' }, 200, { 'Cache-Control': 'no-store' }));

  /** Readiness: 503 when a required dependency fails. Details go to the log, statuses to the caller. */
  app.get('/api/health', async (c) => {
    const report = await deps.health();
    const failed = Object.entries(report.checks).filter(([, check]) => check.status === 'fail');
    if (failed.length) deps.logger.warn('health.check_failed', { status: report.status, failed: Object.fromEntries(failed.map(([name, check]) => [name, check.error])) });
    return c.json(
      {
        status: report.status,
        checks: Object.fromEntries(Object.entries(report.checks).map(([name, check]) => [name, check.status])),
        bus: deps.bus.mode,
        runsInFlight: deps.manager.inFlight,
      },
      report.status === 'down' ? 503 : 200,
      { 'Cache-Control': 'no-store' },
    );
  });

  app.route('/v2', v2Routes({ ...stream, db: deps.db, keys: deps.keys, manager: deps.manager, sessions: deps.sessions }));
  app.route('/embed/v1', v1Routes({ ...stream, db: deps.db, keys: deps.keys, manager: deps.manager }));

  app.notFound(() => Response.json(errorBody('not_found', 'Not found'), { status: 404 }));
  app.onError((error) => {
    deps.logger.error('http.unhandled', { error });
    return Response.json(errorBody('internal', 'Something went wrong. Try again.'), { status: 500 });
  });
  return app;
}
