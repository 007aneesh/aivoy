import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import postgres from 'postgres';
import { ConfigError, isLocalDatabaseUrl, loadConfig, redactUrl, type Env } from '@aivoy/config';
import { migrationStatus } from '@aivoy/db';
import { createKeyProvider, rewrapStatus, type KeyProvider } from '@aivoy/secrets';
import { dockerRunning } from '../exec';
import type { Output, Status } from '../ui';

export interface Check {
  status: Exclude<Status, 'info'>;
  label: string;
  detail?: string;
}

export interface DoctorOptions {
  root: string;
  env?: Env;
  out: Output;
  checkDocker?: (cwd: string) => boolean;
  /** Reads the runtime's `/api/health`. Injected by tests. */
  probeRuntime?: (url: string) => Promise<RuntimeProbe>;
}

export type RuntimeProbe = { reachable: false } | { reachable: true; status: string; bus?: string };

/** GET `<runtime>/api/health` with a short timeout. */
export async function probeRuntime(url: string, timeoutMs = 2000): Promise<RuntimeProbe> {
  try {
    const res = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => ({}))) as { status?: string; bus?: string };
    return { reachable: true, status: body.status ?? `http ${res.status}`, bus: body.bus };
  } catch {
    return { reachable: false };
  }
}

/** The chat runtime (ADR 0001): chat answers 502 until it runs. */
export async function runtimeCheck(url: string, probe: (url: string) => Promise<RuntimeProbe>): Promise<Check> {
  const result = await probe(url);
  if (!result.reachable) {
    return { status: 'warn', label: 'chat runtime not reachable', detail: `${url}: start it with \`pnpm aivoy dev\` or \`docker run aivoy runtime\`; embeds answer 502 until it runs` };
  }
  if (result.status !== 'ok') return { status: 'warn', label: `chat runtime ${result.status}`, detail: `${url}/api/health; see the runtime log for the failing check` };
  return { status: 'ok', label: `chat runtime healthy (${result.bus ?? 'unknown'} event bus)`, detail: url };
}

function tcpReachable(url: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : u.protocol === 'rediss:' ? 6380 : u.protocol === 'redis:' ? 6379 : 80);
    const socket = connect({ host: u.hostname, port, timeout: timeoutMs });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Reports credentials still sealed the v1 way, webhook secrets that are not
 * encrypted, and either of them wrapped with a retired master key. Empty when
 * the master key is not configured (already reported).
 */
async function storedSecretsChecks(sql: postgres.Sql, env: Env): Promise<Check[]> {
  let keys;
  try {
    keys = createKeyProvider(loadConfig({ env, scope: 'secrets' }).secrets);
  } catch {
    return [];
  }
  return [await credentialsCheck(sql, keys), await webhookSecretsCheck(sql, keys)];
}

async function credentialsCheck(sql: postgres.Sql, keys: KeyProvider): Promise<Check> {
  const rows = await sql<{ wrappedKey: string | null; keyProvider: string | null; keyId: string | null }[]>`
    select wrapped_key as "wrappedKey", key_provider as "keyProvider", key_id as "keyId" from provider_credentials`;
  const { legacy, oldKey } = rewrapStatus(keys, rows);
  if (legacy + oldKey === 0) return { status: 'ok', label: `credentials use the current master key (${rows.length})` };
  const parts = [legacy ? `${legacy} legacy` : '', oldKey ? `${oldKey} on a previous master key` : ''].filter(Boolean).join(', ');
  return { status: 'warn', label: `${legacy + oldKey} credential(s) need rewrapping (${parts})`, detail: 'run `pnpm aivoy secrets rewrap`' };
}

async function webhookSecretsCheck(sql: postgres.Sql, keys: KeyProvider): Promise<Check> {
  const rows = await sql<{ wrappedKey: string | null; keyProvider: string | null; keyId: string | null }[]>`
    select webhook_wrapped_key as "wrappedKey", webhook_key_provider as "keyProvider", webhook_key_id as "keyId" from organizations`;
  // For webhook secrets, no wrapped key means the secret itself is readable.
  const { legacy: readable, oldKey } = rewrapStatus(keys, rows);
  if (readable + oldKey === 0) return { status: 'ok', label: `webhook secrets use the current master key (${rows.length})` };
  const parts = [readable ? `${readable} not encrypted` : '', oldKey ? `${oldKey} on a previous master key` : ''].filter(Boolean).join(', ');
  return { status: 'warn', label: `${readable + oldKey} webhook secret(s) need encrypting or rewrapping (${parts})`, detail: 'run `pnpm aivoy secrets rewrap`; the runtime also encrypts readable ones' };
}

/**
 * Since M3b a key with no allowed origins is server-to-server only: the
 * runtime refuses browser requests with it. Before, such a key accepted any
 * origin, so an embed using one stops working after the upgrade.
 */
async function serverOnlyKeysCheck(sql: postgres.Sql): Promise<Check | null> {
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from publishable_keys where revoked_at is null and jsonb_array_length(allowed_origins) = 0`;
  if (!row?.n) return null;
  return {
    status: 'warn',
    label: `${row.n} active key(s) have no allowed origins and refuse browser requests`,
    detail: 'add the site origins under Keys if a page embeds them; keys used only from servers need nothing',
  };
}

/** Without a worker, uploads and crawls wait forever and nothing else shows it. */
export async function jobQueueCheck(sql: postgres.Sql): Promise<Check> {
  const [schema] = await sql<{ exists: boolean }[]>`select to_regclass('pgboss.job') is not null as exists`;
  if (!schema?.exists) return { status: 'fail', label: 'job queue not set up', detail: 'run `pnpm aivoy migrate`' };
  const [row] = await sql<{ waiting: number; minutes: number }[]>`
    select count(*)::int as waiting, coalesce(floor(extract(epoch from now() - min(start_after)) / 60), 0)::int as minutes
    from pgboss.job where name in ('kb.ingest', 'kb.crawl') and state in ('created', 'retry') and start_after < now() - interval '5 minutes'`;
  if (row?.waiting) return { status: 'warn', label: `${row.waiting} job(s) waiting for up to ${row.minutes} min`, detail: 'start a worker with `pnpm aivoy dev` or `docker run aivoy worker`' };
  return { status: 'ok', label: 'job queue ready' };
}

/** The oldest Node release aivoy runs on. The AI SDK and Hono need 22.12. */
export const MIN_NODE = [22, 12] as const;

export function nodeVersionCheck(version: string): Check {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok
    ? { status: 'ok', label: `Node ${version}` }
    : { status: 'fail', label: `Node ${version}`, detail: `aivoy needs Node ${MIN_NODE.join('.')} or newer` };
}

/** Knowledge needs pgvector 0.8 (iterative index scans). Migrations stop without it, so this is a failure, not a warning. */
export function pgvectorCheck(v: { available: string | null; installed: string | null; canCreate: boolean }): Check {
  const recent = (version: string) => {
    const [major = 0, minor = 0] = version.split('.').map(Number);
    return major > 0 || minor >= 8;
  };
  const found = v.installed ?? v.available;
  if (!found) return { status: 'fail', label: 'pgvector not available', detail: 'migrations need it; install pgvector 0.8 or newer, or use the pgvector/pgvector image' };
  if (!recent(found)) {
    const upgrade = v.installed && v.available && recent(v.available) ? 'run `ALTER EXTENSION vector UPDATE`' : 'upgrade pgvector on the server';
    return { status: 'fail', label: `pgvector ${found}`, detail: `aivoy needs 0.8 or newer; ${upgrade}` };
  }
  if (!v.installed && !v.canCreate) return { status: 'warn', label: `pgvector ${found} available, not enabled`, detail: 'this role may not create extensions; have an administrator run `CREATE EXTENSION vector` before `aivoy migrate`' };
  return { status: 'ok', label: `pgvector ${found} ${v.installed ? 'enabled' : 'available'}` };
}

/** Runs every check and returns them. Never throws. */
export async function runChecks({ root, env = process.env, checkDocker = dockerRunning, probeRuntime: probe = probeRuntime }: Omit<DoctorOptions, 'out'>): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  add(nodeVersionCheck(process.versions.node));

  // Containers get configuration from the environment, not files or a Docker daemon.
  const inContainer = env.AIVOY_IN_CONTAINER === '1';
  if (!inContainer) add(existsSync(join(root, '.env')) ? { status: 'ok', label: '.env present' } : { status: 'warn', label: 'no .env', detail: 'run `pnpm aivoy init`, or provide the variables in the environment' });

  try {
    loadConfig({ env });
    add({ status: 'ok', label: 'configuration valid' });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    add({ status: 'fail', label: 'configuration invalid', detail: e.issues.join('; ') });
  }

  let database: { url: string; ssl: 'auto' | 'require' | 'disable' } | null = null;
  try {
    database = loadConfig({ env, scope: 'database' }).database;
  } catch {
    // Already reported above.
  }

  if (database) {
    if (!inContainer && isLocalDatabaseUrl(database.url)) {
      add(checkDocker(root) ? { status: 'ok', label: 'Docker running' } : { status: 'warn', label: 'Docker not running', detail: 'needed for the local Postgres in docker-compose.yml' });
    }
    const sql = postgres(database.url, { max: 1, connect_timeout: 5, ssl: database.ssl === 'disable' || (database.ssl === 'auto' && isLocalDatabaseUrl(database.url)) ? false : 'require', onnotice: () => {} });
    try {
      const [row] = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
      const num = Number(row?.v ?? 0);
      const version = `${Math.floor(num / 10000)}`;
      add(num >= 140000 ? { status: 'ok', label: `Postgres ${version} reachable`, detail: redactUrl(database.url) } : { status: 'fail', label: `Postgres ${version}`, detail: 'aivoy needs Postgres 14 or newer' });

      const [vec] = await sql<{ available: string | null; installed: string | null; canCreate: boolean }[]>`
        select (select default_version from pg_available_extensions where name = 'vector') as available,
               (select extversion from pg_extension where extname = 'vector') as installed,
               (select rolsuper from pg_roles where rolname = current_user) or has_database_privilege(current_database(), 'CREATE') as "canCreate"`;
      add(pgvectorCheck(vec ?? { available: null, installed: null, canCreate: false }));

      try {
        const status = await migrationStatus(database);
        add(status.pending.length === 0 ? { status: 'ok', label: `migrations up to date (${status.applied})` } : { status: 'warn', label: `${status.pending.length} migration(s) pending`, detail: 'run `pnpm aivoy migrate`' });
        if (status.pending.length === 0) {
          for (const check of await storedSecretsChecks(sql, env)) add(check);
          const keysCheck = await serverOnlyKeysCheck(sql);
          if (keysCheck) add(keysCheck);
          add(await jobQueueCheck(sql));
        }
      } catch (e) {
        add({ status: 'fail', label: 'migration status unknown', detail: e instanceof Error ? e.message : String(e) });
      }
    } catch (e) {
      add({ status: 'fail', label: 'Postgres unreachable', detail: `${redactUrl(database.url)}: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      await sql.end({ timeout: 1 }).catch(() => {});
    }
  }

  if (existsSync(join(root, 'packages/aivoy'))) {
    add(existsSync(join(root, 'packages/aivoy/dist/standalone.global.js')) ? { status: 'ok', label: 'widget bundle built' } : { status: 'warn', label: 'widget bundle not built', detail: 'run `pnpm build` (or `pnpm aivoy dev`, which builds it)' });
  }

  // ADR 0002: Redis is optional; without it runs notify each other through Postgres.
  add({ status: 'ok', label: `event bus: ${env.REDIS_URL ? 'Redis pub/sub' : 'Postgres LISTEN/NOTIFY'}`, detail: env.REDIS_URL ? undefined : 'set REDIS_URL to use Redis' });
  if (env.REDIS_URL) {
    add((await tcpReachable(env.REDIS_URL)) ? { status: 'ok', label: 'Redis reachable' } : { status: 'warn', label: 'Redis unreachable', detail: redactUrl(env.REDIS_URL) });
  }
  add(await runtimeCheck(env.AIVOY_RUNTIME_URL || 'http://localhost:3040', probe));
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    add((await tcpReachable(env.OTEL_EXPORTER_OTLP_ENDPOINT)) ? { status: 'ok', label: 'OTLP endpoint reachable' } : { status: 'warn', label: 'OTLP endpoint unreachable', detail: env.OTEL_EXPORTER_OTLP_ENDPOINT });
  }

  return checks;
}

/** Prints every check. Exit code 1 when any check failed, 0 otherwise (warnings included). */
export async function doctor(opts: DoctorOptions): Promise<number> {
  const checks = await runChecks(opts);
  for (const c of checks) opts.out.status(c.status, c.label, c.detail);
  const failed = checks.filter((c) => c.status === 'fail').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  opts.out.line();
  opts.out.line(failed ? `${failed} problem(s), ${warned} warning(s)` : warned ? `ready, ${warned} warning(s)` : 'ready');
  return failed ? 1 : 0;
}
