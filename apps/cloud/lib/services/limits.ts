import { eq } from 'drizzle-orm';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { recordAudit } from './audit';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

/** Organization-wide limits (M3b). Null means the instance default (or, for caps, no cap). */
export interface OrganizationLimitsInput {
  messagesPerMinute: number | null;
  concurrentRuns: number | null;
  monthlyMessageCap: number | null;
  dailyTokenBudget: number | null;
}

const EMPTY: OrganizationLimitsInput = { messagesPerMinute: null, concurrentRuns: null, monthlyMessageCap: null, dailyTokenBudget: null };

export async function getOrganizationLimits(db: DbOrTx, actor: ServiceActor): Promise<OrganizationLimitsInput> {
  can(actor, 'config.read');
  const [row] = await db.select().from(schema.organizationLimits).where(eq(schema.organizationLimits.organizationId, actor.organizationId)).limit(1);
  if (!row) return { ...EMPTY };
  return { messagesPerMinute: row.messagesPerMinute, concurrentRuns: row.concurrentRuns, monthlyMessageCap: row.monthlyMessageCap, dailyTokenBudget: row.dailyTokenBudget };
}

/** Saves the organization's limits. All null removes the row, so instance defaults apply. */
export async function setOrganizationLimits(db: Db, actor: ServiceActor, input: OrganizationLimitsInput): Promise<void> {
  can(actor, 'limits.manage');
  for (const [name, value] of Object.entries(input)) {
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 2_000_000_000)) throw new ServiceError(`${name} must be a positive whole number or empty.`);
  }
  await db.transaction(async (tx) => {
    const before = await getOrganizationLimits(tx, actor);
    if (Object.values(input).every((v) => v === null)) {
      await tx.delete(schema.organizationLimits).where(eq(schema.organizationLimits.organizationId, actor.organizationId));
    } else {
      const values = { ...input, updatedBy: actor.userId, updatedAt: new Date() };
      await tx
        .insert(schema.organizationLimits)
        .values({ organizationId: actor.organizationId, ...values })
        .onConflictDoUpdate({ target: schema.organizationLimits.organizationId, set: values });
    }
    await recordAudit(tx, actor, { action: 'limits.updated', targetType: 'organization', targetId: actor.organizationId, metadata: { before, after: input } });
  });
}
