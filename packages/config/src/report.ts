import { isLocalDatabaseUrl } from './schema';

/** Removes the password from a connection URL. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<malformed url>';
  }
}

interface ReportInput {
  env: string;
  database: { url: string; ssl: string; poolMax?: number };
  telemetry: { serviceName: string; logLevel: string; otlpEndpoint?: string; metricsPort?: number };
  secrets?: { provider: string };
  auth?: { provider: string };
  app?: { publicUrl: string };
  redis?: { url: string };
  runtime?: { port: number; url: string };
}

/**
 * One line per resolved setting, with secrets removed. Printed at startup
 * so an operator can see which drivers a process is actually using.
 */
export function describeConfig(config: ReportInput): string[] {
  const lines = [
    `env: ${config.env}`,
    `database: ${redactUrl(config.database.url)} (${isLocalDatabaseUrl(config.database.url) ? 'local' : 'remote'}, ssl=${config.database.ssl})`,
    `cache: ${config.redis ? `redis ${redactUrl(config.redis.url)}` : 'in-process'}`,
    `event bus: ${config.redis ? 'redis pub/sub' : 'postgres listen/notify'}`,
    `tracing: ${config.telemetry.otlpEndpoint ? `otlp ${config.telemetry.otlpEndpoint}` : 'off'}`,
    `metrics: ${[config.telemetry.metricsPort ? `prometheus :${config.telemetry.metricsPort}/metrics` : null, config.telemetry.otlpEndpoint ? 'otlp' : null].filter(Boolean).join(', ') || 'off'}`,
    `log level: ${config.telemetry.logLevel}`,
  ];
  if (config.secrets) lines.push(`secrets: ${config.secrets.provider}`);
  if (config.auth) lines.push(`auth: ${config.auth.provider}`);
  if (config.app) lines.push(`public url: ${config.app.publicUrl}`);
  if (config.runtime) lines.push(`runtime: ${redactUrl(config.runtime.url)} (listens on ${config.runtime.port})`);
  return lines;
}
