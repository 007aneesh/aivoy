import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { recordAudit } from './audit';
import type { EnvironmentSlug } from './organizations';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

export function generatePublicToken(): string {
  return `pk_${randomBytes(24).toString('base64url')}`;
}

/** Per-key overrides of the instance rate limits (M3b). Null uses the organization's or the instance default. */
export interface KeyLimits {
  sessionsPerMinute: number | null;
  messagesPerMinute: number | null;
  messagesPerSession: number | null;
  monthlyMessageCap: number | null;
}

export interface KeyInput extends Partial<KeyLimits> {
  label: string;
  environment: EnvironmentSlug;
  /** Empty means server-to-server only: browsers, which send Origin, are refused. */
  allowedOrigins: string[];
  monthlyMessageCap: number | null;
}

const LIMIT_FIELDS = ['sessionsPerMinute', 'messagesPerMinute', 'messagesPerSession', 'monthlyMessageCap'] as const;

function checkLimits(limits: Partial<KeyLimits>) {
  for (const name of LIMIT_FIELDS) {
    const value = limits[name];
    if (value != null && (!Number.isInteger(value) || value < 1 || value > 2_000_000_000)) throw new ServiceError(`${name} must be a positive whole number or empty.`);
  }
}

export async function createKey(db: Db, actor: ServiceActor, input: KeyInput): Promise<{ id: string; publicToken: string }> {
  can(actor, 'keys.manage');
  checkLimits(input);
  return db.transaction(async (tx) => {
    const [env] = await tx
      .select({ id: schema.environments.id })
      .from(schema.environments)
      .where(and(eq(schema.environments.organizationId, actor.organizationId), eq(schema.environments.slug, input.environment)))
      .limit(1);
    if (!env) throw new ServiceError(`Environment ${input.environment} not found.`, 404);
    const publicToken = generatePublicToken();
    const [row] = await tx
      .insert(schema.publishableKeys)
      .values({
        organizationId: actor.organizationId,
        environmentId: env.id,
        publicToken,
        label: input.label,
        allowedOrigins: input.allowedOrigins,
        monthlyMessageCap: input.monthlyMessageCap,
        sessionsPerMinute: input.sessionsPerMinute ?? null,
        messagesPerMinute: input.messagesPerMinute ?? null,
        messagesPerSession: input.messagesPerSession ?? null,
      })
      .returning({ id: schema.publishableKeys.id });
    await recordAudit(tx, actor, {
      action: 'key.created',
      targetType: 'publishable_key',
      targetId: row!.id,
      metadata: { label: input.label, environment: input.environment, allowedOrigins: input.allowedOrigins },
    });
    return { id: row!.id, publicToken };
  });
}

export async function listKeys(db: DbOrTx, actor: ServiceActor) {
  can(actor, 'config.read');
  return db
    .select({
      key: schema.publishableKeys,
      environment: schema.environments.slug,
    })
    .from(schema.publishableKeys)
    .innerJoin(schema.environments, eq(schema.environments.id, schema.publishableKeys.environmentId))
    .where(eq(schema.publishableKeys.organizationId, actor.organizationId))
    .orderBy(desc(schema.publishableKeys.createdAt));
}

export async function revokeKey(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'keys.manage');
  await db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.publishableKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.publishableKeys.id, id), eq(schema.publishableKeys.organizationId, actor.organizationId), isNull(schema.publishableKeys.revokedAt)))
      .returning({ label: schema.publishableKeys.label });
    if (!rows.length) throw new ServiceError('Key not found or already revoked.', 404);
    await recordAudit(tx, actor, { action: 'key.revoked', targetType: 'publishable_key', targetId: id, metadata: rows[0] });
  });
}

/** Deletes a key and, through the foreign key, its usage history. */
export async function deleteKey(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'keys.manage');
  await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.publishableKeys)
      .where(and(eq(schema.publishableKeys.id, id), eq(schema.publishableKeys.organizationId, actor.organizationId)))
      .returning({ label: schema.publishableKeys.label });
    if (!rows.length) throw new ServiceError('Key not found.', 404);
    await recordAudit(tx, actor, { action: 'key.deleted', targetType: 'publishable_key', targetId: id, metadata: rows[0] });
  });
}

/** Changes a key's limit overrides. The runtime picks them up when the console publishes `inv:key:<id>`. */
export async function updateKeyLimits(db: Db, actor: ServiceActor, id: string, limits: KeyLimits): Promise<void> {
  can(actor, 'keys.manage');
  checkLimits(limits);
  const values = Object.fromEntries(LIMIT_FIELDS.map((f) => [f, limits[f]])) as unknown as KeyLimits;
  await db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.publishableKeys)
      .set(values)
      .where(and(eq(schema.publishableKeys.id, id), eq(schema.publishableKeys.organizationId, actor.organizationId)))
      .returning({ label: schema.publishableKeys.label });
    if (!rows.length) throw new ServiceError('Key not found.', 404);
    await recordAudit(tx, actor, { action: 'key.limits_updated', targetType: 'publishable_key', targetId: id, metadata: { ...values } });
  });
}
