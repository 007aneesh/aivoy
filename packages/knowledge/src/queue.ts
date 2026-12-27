import type { DatabaseConfig } from '@aivoy/config';
import { isLocalDatabaseUrl } from '@aivoy/config';
import type { Db } from '@aivoy/db';
import { sql } from 'drizzle-orm';
import { fromDrizzle, PgBoss, type Queue } from 'pg-boss';

/** Background jobs. Each job names a row; the row holds the state. */
export interface Jobs {
  'kb.ingest': { documentId: string };
  'kb.crawl': { sourceId: string };
  'kb.resync': Record<string, never>;
  'kb.cleanup': Record<string, never>;
}
export type JobName = keyof Jobs;

/** Jobs that used up their retries, or whose worker died on the last one, land here to be marked as failed. */
export const DEAD_QUEUE = 'kb.dead';

type QueueSettings = Omit<Queue, 'name'>;
/** A worker that stops answering for this long loses the job, and another picks it up. */
const heartbeat = { heartbeatSeconds: 60 };

export const QUEUES: Record<JobName, QueueSettings> = {
  // `short`: at most one waiting job per document. One may also be running; the newer content wins (see ingest.ts).
  'kb.ingest': { policy: 'short', retryLimit: 4, retryDelay: 10, retryBackoff: true, expireInSeconds: 15 * 60, deadLetter: DEAD_QUEUE, ...heartbeat },
  'kb.crawl': { policy: 'short', retryLimit: 4, retryDelay: 60, retryBackoff: true, expireInSeconds: 60 * 60, deadLetter: DEAD_QUEUE, ...heartbeat },
  'kb.resync': { policy: 'short', retryLimit: 0, expireInSeconds: 5 * 60 },
  'kb.cleanup': { policy: 'short', retryLimit: 2, retryDelay: 30, expireInSeconds: 10 * 60 },
};

export type BossConfig = Pick<DatabaseConfig, 'url' | 'ssl'>;

function connection(config: BossConfig) {
  const tls = config.ssl === 'require' || (config.ssl === 'auto' && !isLocalDatabaseUrl(config.url));
  // Same as `createDatabase`: encrypted, without checking the certificate chain.
  return { connectionString: config.url, ssl: tls ? { rejectUnauthorized: false } : false };
}

/**
 * Creates or upgrades the `pgboss` schema, the queues and their schedules.
 * Part of `aivoy migrate`, so running services need no rights to change the
 * schema. Safe to run again.
 */
export async function migrateQueue(config: BossConfig): Promise<void> {
  const boss = new PgBoss({ ...connection(config), max: 2, migrate: true, supervise: false, schedule: false });
  boss.on('error', () => {});
  await boss.start();
  try {
    const existing = new Set((await boss.getQueues()).map((q) => q.name));
    const ensure = async (name: string, settings: QueueSettings) => {
      if (!existing.has(name)) return boss.createQueue(name, settings);
      const { policy: _fixed, ...changeable } = settings;
      return boss.updateQueue(name, changeable);
    };
    await ensure(DEAD_QUEUE, { retryLimit: 10, retryDelay: 30 });
    for (const [name, settings] of Object.entries(QUEUES)) await ensure(name, settings);
    await boss.schedule('kb.resync', '*/10 * * * *');
    await boss.schedule('kb.cleanup', '*/10 * * * *');
  } finally {
    await boss.stop({ graceful: false });
  }
}

/** The worker's side: polls, runs schedules and recovers jobs of dead workers. */
export function createWorkerBoss(config: BossConfig, onError: (error: Error) => void): PgBoss {
  const boss = new PgBoss({ ...connection(config), max: 5, migrate: false, supervise: true, schedule: true });
  boss.on('error', onError);
  return boss;
}

type DbOrTx = Pick<Db, 'execute'>;

/** Adds jobs from the console or another job. */
export class JobSender {
  private started: Promise<PgBoss> | null = null;
  constructor(private readonly db: Db) {}

  /**
   * Call before opening the transaction `send` runs in. The first use reads
   * the queue settings on another connection; with a pool of one (serverless)
   * that would wait forever for the transaction to give its connection back.
   */
  async ready(): Promise<void> {
    await this.boss();
  }

  private boss(): Promise<PgBoss> {
    this.started ??= (async () => {
      const boss = new PgBoss({ db: fromDrizzle(this.db, sql), migrate: false, supervise: false, schedule: false });
      boss.on('error', () => {});
      return boss.start();
    })().catch((e) => {
      this.started = null;
      throw e;
    });
    return this.started;
  }

  /**
   * Adds a job inside `tx`: it exists only if the transaction commits.
   * `key` allows one waiting job per value; a second is dropped.
   */
  async send<N extends JobName>(tx: DbOrTx, name: N, data: Jobs[N], key?: string): Promise<void> {
    const boss = await this.boss();
    await boss.send(name, data, { db: fromDrizzle(tx, sql), ...(key ? { singletonKey: key } : {}) });
  }

  async stop(): Promise<void> {
    const boss = await this.started?.catch(() => null);
    await boss?.stop({ graceful: false });
  }
}

/** Age of the oldest job that could run now but has not started, in seconds. */
export async function queueLagSeconds(db: DbOrTx): Promise<number> {
  const [row] = await db.execute<{ lag: number | null }>(
    sql`select extract(epoch from now() - min(start_after))::float8 as lag from pgboss.job where name like 'kb.%' and state in ('created', 'retry') and start_after <= now()`,
  );
  return Math.max(0, Math.round(Number(row?.lag ?? 0)));
}
