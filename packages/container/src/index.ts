import { describeConfig, type ConfigFor, type Scope, type TelemetryConfig } from '@aivoy/config';
import { createDatabase, type Database, type Db } from '@aivoy/db';
import { createLogger, type Logger } from '@aivoy/observability';
import type { Telemetry } from '@aivoy/observability';
import { Lifecycle, type HealthReport, type LifecycleOptions } from './lifecycle';

export { Lifecycle, type CheckResult, type HealthReport, type LifecycleOptions, type Service } from './lifecycle';

export interface Container<S extends Scope = 'full'> {
  config: Readonly<ConfigFor<S>>;
  logger: Logger;
  database: Database;
  /** Drizzle client. Same as `database.db`. */
  db: Db;
  lifecycle: Lifecycle;
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): Promise<HealthReport>;
}

export interface CreateContainerOptions extends Pick<LifecycleOptions, 'stopTimeoutMs' | 'checkTimeoutMs'> {
  /** Which process this is (`console`, `cli`, later `runtime`, `worker`). Added to every log line and trace. */
  role: string;
  logger?: Logger;
  serverless?: boolean;
  /**
   * Pass `startTelemetry` from `@aivoy/observability/telemetry` to trace this
   * process. It is injected rather than imported here so that processes
   * without tracing (the CLI, tests) never load the OpenTelemetry SDK, and so
   * bundlers include the SDK only in the app's boot file.
   */
  startTelemetry?: (config: TelemetryConfig, attributes: Record<string, string>) => Promise<Telemetry>;
}

/**
 * Composition root. Builds every shared service from validated config, in
 * dependency order. Nothing connects or starts until `start()`.
 *
 * Order: telemetry → database. Later milestones add cache, queue, secrets,
 * LLM registry and the rest here, not in module scope.
 */
export function createContainer<S extends Scope>(config: Readonly<ConfigFor<S>>, opts: CreateContainerOptions): Container<S> {
  const logger =
    opts.logger ??
    createLogger({ level: config.telemetry.logLevel, base: { service: config.telemetry.serviceName, role: opts.role } });

  const lifecycle = new Lifecycle({
    stopTimeoutMs: opts.stopTimeoutMs,
    checkTimeoutMs: opts.checkTimeoutMs,
    onStopError: (service, error) => logger.error('service.stop_failed', { service, error }),
  });

  if (opts.startTelemetry) {
    const start = opts.startTelemetry;
    let telemetry: Telemetry | null = null;
    lifecycle.add({
      name: 'telemetry',
      required: false,
      async start() {
        telemetry = await start(config.telemetry, { 'aivoy.role': opts.role });
      },
      async stop() {
        await telemetry?.shutdown();
      },
    });
  }

  const database = createDatabase(config.database, {
    serverless: opts.serverless,
    applicationName: `aivoy-${opts.role}`,
  });
  lifecycle.add({
    name: 'database',
    required: true,
    stop: () => database.close(),
    check: async () => {
      await database.ping();
    },
  });

  return {
    config,
    logger,
    database,
    db: database.db,
    lifecycle,
    async start() {
      await lifecycle.start();
      logger.info('container.started', { config: describeConfig(config as Parameters<typeof describeConfig>[0]) });
    },
    async stop() {
      await lifecycle.stop();
      logger.info('container.stopped');
    },
    health: () => lifecycle.health(),
  };
}

/**
 * Stops the container on SIGTERM and SIGINT, then exits. For long-running
 * processes that own their HTTP server. Returns a function that removes the handlers.
 */
export function installShutdownHandlers(
  container: Pick<Container<Scope>, 'stop' | 'logger'>,
  opts: { signals?: NodeJS.Signals[]; exit?: (code: number) => void } = {},
): () => void {
  const signals = opts.signals ?? ['SIGTERM', 'SIGINT'];
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let stopping = false;
  const handler = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    container.logger.info('process.shutdown', { signal });
    container.stop().then(
      () => exit(0),
      (error) => {
        container.logger.error('process.shutdown_failed', { error });
        exit(1);
      },
    );
  };
  for (const s of signals) process.once(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}
