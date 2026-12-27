import { and, asc, eq } from 'drizzle-orm';
import { schema, type Db } from '@aivoy/db';
import type { ServiceActor } from '../lib/services';

/**
 * Scripts act as the organization's first owner, so every change they make
 * passes the same permission checks and lands in the audit log under a label
 * that names the script.
 */
export async function scriptActor(db: Db, organizationId: string | undefined, script: string): Promise<ServiceActor> {
  const [row] = await db
    .select({ organizationId: schema.memberships.organizationId, userId: schema.users.id, email: schema.users.email })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.role, 'owner'), organizationId ? eq(schema.memberships.organizationId, organizationId) : undefined))
    .orderBy(asc(schema.memberships.createdAt))
    .limit(1);
  if (!row) {
    throw new Error(organizationId ? `Organization ${organizationId} not found or has no owner.` : 'No organization with an owner exists. Sign in to the console first.');
  }
  return { userId: row.userId, organizationId: row.organizationId, role: 'owner', label: `script:${script} as ${row.email ?? row.userId}` };
}
