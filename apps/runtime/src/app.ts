import { CLIENT_ADDRESS_HEADER, clientIp, type ClientAddressSigner } from '@aivoy/net/client-address';
import { lazyMeter } from '@aivoy/observability/metrics';
import type { HealthReport } from '@aivoy/container';
import type { Logger } from '@aivoy/observability';
import type { ContextLoader, EventBus, IdentityVerifier, LimitDefaults, LimitPolicy, RunManager, SessionStore } from '@aivoy/runtime-core';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { errorBody } from './http';
import { v1Routes } from './routes/v1';
import { v2Routes } from './routes/v2';
import type { SessionSigner } from './session';

export interface RuntimeDeps {
  bus: EventBus;
  loader: ContextLoader;
  limits: LimitPolicy;
  limitDefaults: LimitDefaults;
  identity: IdentityVerifier;
  sessionStore: SessionStore;
  manager: RunManager;
  sessions: SessionSigner;
  sessionMaxHours: number;
  /** Proxies in front of the runtime that append to `X-Forwarded-For` (`AIVOY_TRUST_PROXY`). */
  trustProxy: number;
  /** Checks the visitor address the console sends along. */
  clientAddress: ClientAddressSigner;
  logger: Logger;
  health(): Promise<HealthReport>;
  /** SSE comment interval that keeps proxies from closing idle streams. */
  keepAliveMs?: number;
}

const unverified = lazyMeter('aivoy.runtime').createCounter('aivoy.client_address.unverified', { description: 'Requests whose visitor address was not signed by our console' });

/** Reports a zero, so an alert on the increase sees the first one. Call it once telemetry runs. */
export function announceClientAddressMetrics(): void {
  unverified.add(0);
}

/** The runtime's HTTP surface. Built from injected services, so tests drive it with `app.request()`. */
export function createApp(deps: RuntimeDeps) {
  const stream = { store: deps.manager.store, bus: deps.bus, logger: deps.logger, keepAliveMs: deps.keepAliveMs ?? 15_000 };
  const app = new Hono();

  // The console's changes reach every instance's caches through the bus.
  deps.bus.onInvalidate((target) => {
    deps.loader.invalidate(target);
    if (target.type === 'ikey') deps.identity.invalidate(target.id);
  });

  let warnedAt = -Infinity;
  const ip = (c: Context) => {
    const signed = c.req.header(CLIENT_ADDRESS_HEADER);
    if (signed !== undefined) {
      const address = deps.clientAddress.verify(signed);
      if (address) return address;
      unverified.add(1);
      // Anyone can send the header, so it must not fill the log.
      if (Date.now() - warnedAt > 60_000) {
        warnedAt = Date.now();
        deps.logger.warn('client_address.unverified', { hint: 'If your console sent it: both services need the same AIVOY_MASTER_KEY and correct clocks' });
      }
    }
    let socket: string | null = null;
    try {
      socket = getConnInfo(c).remote.address ?? null;
    } catch {
      // `app.request()` in tests has no socket.
    }
    return clientIp(c.req.header('x-forwarded-for'), socket, deps.trustProxy);
  };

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

  app.route(
    '/v2',
    v2Routes({
      ...stream,
      loader: deps.loader,
      limits: deps.limits,
      limitDefaults: deps.limitDefaults,
      identity: deps.identity,
      sessionStore: deps.sessionStore,
      manager: deps.manager,
      sessions: deps.sessions,
      sessionMaxHours: deps.sessionMaxHours,
      ip,
    }),
  );
  app.route('/embed/v1', v1Routes({ ...stream, loader: deps.loader, limits: deps.limits, manager: deps.manager, ip }));

  app.notFound(() => Response.json(errorBody('not_found', 'Not found'), { status: 404 }));
  app.onError((error) => {
    deps.logger.error('http.unhandled', { error });
    return Response.json(errorBody('internal', 'Something went wrong. Try again.'), { status: 500 });
  });
  return app;
}
