import { and, desc, eq, lt } from 'drizzle-orm';
import { schema } from '@aivoy/db';
import { can, type DbOrTx, type ServiceActor } from './types';

export interface AuditInput {
  action: string;
  targetType?: string;
  targetId?: string;
  /** Never put secrets here. */
  metadata?: Record<string, unknown>;
}

/** Writes one audit row. Call it inside the transaction that made the change. */
export async function recordAudit(db: DbOrTx, actor: ServiceActor, input: AuditInput): Promise<void> {
  await db.insert(schema.auditEvents).values({
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: input.action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    metadata: input.metadata ?? {},
    ip: actor.ip ?? null,
    userAgent: actor.userAgent ? actor.userAgent.slice(0, 400) : null,
  });
}

export interface AuditEntry {
  id: string;
  actorLabel: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  ip: string | null;
  createdAt: Date;
}

/** Newest first. Pass the last id as `before` for the next page. */
export async function listAudit(
  db: DbOrTx,
  actor: ServiceActor,
  opts: { limit?: number; before?: string } = {},
): Promise<AuditEntry[]> {
  can(actor, 'audit.read');
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = await db
    .select()
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.organizationId, actor.organizationId),
        opts.before ? lt(schema.auditEvents.id, BigInt(opts.before)) : undefined,
      ),
    )
    .orderBy(desc(schema.auditEvents.id))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id.toString(),
    actorLabel: r.actorLabel,
    action: r.action,
    targetType: r.targetType,
    targetId: r.targetId,
    metadata: r.metadata,
    ip: r.ip,
    createdAt: r.createdAt,
  }));
}
