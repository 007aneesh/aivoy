import { schema, type Database } from '@aivoy/db';
import type { Logger } from '@aivoy/observability';
import { lazyMeter } from '@aivoy/observability/metrics';
import { rewrapAll, sealedWebhookSecret, webhookSecretAad, webhookSecretColumns, type KeyProvider } from '@aivoy/secrets';
import { and, eq, isNull, sql } from 'drizzle-orm';

const runs = lazyMeter('aivoy.runtime').createCounter('aivoy.maintenance.runs', { description: 'Maintenance passes, by outcome' });

/** Arbitrary constant for `pg_try_advisory_xact_lock`: one instance manages partitions at a time. */
const LOCK_ID = 7_314_002;
const BATCH = 1_000;
/** Upper bound on batches per table per pass, so one pass never runs for long. */
const MAX_BATCHES = 50;
const PARTITION_MONTHS_AHEAD = 3;

export interface RetentionConfig {
  conversationDays: number;
  runStepsDays: number;
}

export interface MaintenanceReport {
  partitionsCreated: number;
  partitionsDropped: string[];
  conversationsDeleted: number;
  v1RunsDeleted: number;
  sessionsDeleted: number;
  bucketsDeleted: number;
  /** Expired console sessions and unfinished sign-ins (`@aivoy/auth`). */
  signInsDeleted: number;
  /** Webhook signing secrets that were still readable in the database. */
  webhookSecretsEncrypted: number;
  /** Rows that fell outside every monthly partition. Should stay 0. */
  defaultPartitionRows: number;
}

/**
 * Partitions and retention for the runtime tables (migration 0007,
 * docs/architecture/m3-plan.md): keeps monthly partitions created ahead,
 * drops whole months past retention, and deletes expired conversations, v1
 * runs, chat and console sessions and idle rate-limit buckets in batches. Also encrypts webhook
 * signing secrets stored before migration 0010.
 */
export class Maintenance {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<unknown> | null = null;

  constructor(private readonly opts: { database: Database; logger: Logger; keys: KeyProvider; retention: RetentionConfig; now?: () => number }) {}

  /** Null when another instance holds the partition lock; retention deletes then wait for the next pass. */
  async runOnce(): Promise<MaintenanceReport | null> {
    const { db } = this.opts.database;
    const now = new Date(this.opts.now?.() ?? Date.now());
    const day = 24 * 60 * 60 * 1000;
    const conversationCutoff = new Date(now.getTime() - this.opts.retention.conversationDays * day).toISOString();
    const stepsCutoff = new Date(now.getTime() - this.opts.retention.runStepsDays * day).toISOString();

    // Partition DDL takes short exclusive locks on the parent; keep it in one small transaction under the lock.
    const partitions = await db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${LOCK_ID}) as locked`);
      if (!lock?.locked) return null;
      let created = 0;
      for (const table of ['messages', 'run_steps']) {
        const [row] = await tx.execute<{ n: number }>(sql`select aivoy_ensure_partitions(${table}, now(), ${PARTITION_MONTHS_AHEAD}) as n`);
        created += Number(row?.n ?? 0);
      }
      const dropped = [
        ...(await tx.execute<{ name: string }>(sql`select aivoy_drop_partitions_before('messages', ${conversationCutoff}::timestamptz) as name`)),
        ...(await tx.execute<{ name: string }>(sql`select aivoy_drop_partitions_before('run_steps', ${stepsCutoff}::timestamptz) as name`)),
      ].map((r) => r.name);
      const [dflt] = await tx.execute<{ n: number }>(
        sql`select (select count(*) from messages_default) + (select count(*) from run_steps_default) as n`,
      );
      return { created, dropped, defaultRows: Number(dflt?.n ?? 0) };
    });
    if (!partitions) return null;

    const batched = async (statement: () => SQL) => {
      let total = 0;
      for (let i = 0; i < MAX_BATCHES; i++) {
        const rows = await db.execute(statement());
        total += rows.length;
        if (rows.length < BATCH) break;
      }
      return total;
    };

    // Deleting a conversation cascades to its runs, messages and steps.
    const conversationsDeleted = await batched(
      () => sql`delete from conversations where id in (select id from conversations where created_at < ${conversationCutoff}::timestamptz limit ${BATCH}) returning id`,
    );
    const v1RunsDeleted = await batched(
      () => sql`delete from runs where id in (select id from runs where conversation_id is null and created_at < ${conversationCutoff}::timestamptz limit ${BATCH}) returning id`,
    );
    const sessionsDeleted = await batched(
      () => sql`delete from sessions where id in (select id from sessions where expires_at < now() - interval '7 days' limit ${BATCH}) returning id`,
    );
    const bucketsDeleted = await batched(
      () => sql`delete from rate_limit_buckets where key in (select key from rate_limit_buckets where updated_at < now() - interval '1 hour' limit ${BATCH}) returning key`,
    );

    let signInsDeleted = 0;
    for (const table of [sql`auth_sessions`, sql`auth_verifications`]) {
      signInsDeleted += await batched(() => sql`delete from ${table} where id in (select id from ${table} where expires_at < now() limit ${BATCH}) returning id`);
    }

    return {
      partitionsCreated: partitions.created,
      partitionsDropped: partitions.dropped,
      conversationsDeleted,
      v1RunsDeleted,
      sessionsDeleted,
      bucketsDeleted,
      signInsDeleted,
      webhookSecretsEncrypted: await this.encryptWebhookSecrets(),
      defaultPartitionRows: partitions.defaultRows,
    };
  }

  /** They keep working while readable, so a failure fails the pass (and its alert) but no chat. */
  private async encryptWebhookSecrets(): Promise<number> {
    const { db } = this.opts.database;
    const org = schema.organizations;
    const rows = await db.select().from(org).where(isNull(org.webhookWrappedKey)).limit(BATCH);
    const report = await rewrapAll(
      this.opts.keys,
      rows.map((r) => ({ id: r.id, organizationId: r.id, aad: webhookSecretAad(r.id), plaintext: true, sealed: sealedWebhookSecret(r) })),
      async (row, next) => {
        // Written only if nobody rotated the secret since it was read.
        const updated = await db
          .update(org)
          .set(webhookSecretColumns(next))
          .where(and(eq(org.id, row.id), isNull(org.webhookWrappedKey), eq(org.webhookSigningSecret, row.sealed.ciphertext)))
          .returning({ id: org.id });
        return updated.length > 0;
      },
    );
    if (report.failed.length) throw new Error(`Could not encrypt ${report.failed.length} webhook secret(s): ${report.failed[0]!.error}`);
    return report.encrypted;
  }

  /** One pass now, then every `intervalMs`. Failures are logged and counted, never thrown. */
  start(intervalMs = 10 * 60_000) {
    // A zero first: an alert on `increase()` misses a count whose first sample is already 1.
    runs.add(0, { outcome: 'failed' });
    const pass = async () => {
      if (this.running) return;
      const p = this.runOnce().then(
        (report) => {
          runs.add(1, { outcome: report ? 'ok' : 'skipped' });
          if (!report) return;
          if (report.defaultPartitionRows > 0) {
            this.opts.logger.warn('maintenance.default_partition_rows', { rows: report.defaultPartitionRows });
          }
          this.opts.logger.info('maintenance.completed', { ...report });
        },
        (error) => {
          runs.add(1, { outcome: 'failed' });
          this.opts.logger.error('maintenance.failed', { error });
        },
      );
      this.running = p.finally(() => (this.running = null));
    };
    void pass();
    this.timer = setInterval(() => void pass(), intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }
}

type SQL = ReturnType<typeof sql>;
