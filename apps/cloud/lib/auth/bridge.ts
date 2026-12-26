import { and, eq, sql } from 'drizzle-orm';
import type { Identity, Role } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import type { KeyProvider } from '@aivoy/secrets';
import { recordAudit } from '@/lib/services/audit';
import { createOrganization } from '@/lib/services/organizations';

/** Clerk `org:admin` maps to admin; any other Clerk role maps to editor. */
export function roleFromClerk(clerkRole: string | null | undefined): Role {
  return clerkRole === 'org:admin' ? 'admin' : 'editor';
}

/**
 * Gives a Clerk user a membership in the v1 organization linked to their
 * active Clerk org, once. The first bridged admin becomes owner when the
 * organization has none. Returns the organization id, or null when the
 * identity has no linked v1 organization.
 */
export async function bridgeLegacyClerkOrg(db: Db, user: { id: string; label: string }, identity: Identity): Promise<string | null> {
  if (identity.provider !== 'clerk' || !identity.legacyOrg?.id) return null;
  const clerkOrgId = identity.legacyOrg.id;
  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: schema.organizations.id })
      .from(schema.organizations)
      .where(eq(schema.organizations.legacyClerkOrgId, clerkOrgId))
      .for('update');
    if (!org) return null;
    const [existing] = await tx
      .select({ role: schema.memberships.role })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.organizationId, org.id), eq(schema.memberships.userId, user.id)))
      .limit(1);
    if (existing) return org.id;

    let role = roleFromClerk(identity.legacyOrg!.role);
    if (role === 'admin') {
      const [owners] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.memberships)
        .where(and(eq(schema.memberships.organizationId, org.id), eq(schema.memberships.role, 'owner')));
      if ((owners?.n ?? 0) === 0) role = 'owner';
    }
    await tx.insert(schema.memberships).values({ organizationId: org.id, userId: user.id, role });
    await recordAudit(
      tx,
      { userId: user.id, organizationId: org.id, role, label: user.label },
      { action: 'member.bridged_from_clerk', targetType: 'user', targetId: user.id, metadata: { clerkOrgId, clerkRole: identity.legacyOrg!.role, role } },
    );
    return org.id;
  });
}

/**
 * Creates a personal organization for a user with no memberships. An advisory
 * lock per user keeps two concurrent first requests from creating two.
 */
export async function ensurePersonalOrganization(db: Db, keys: KeyProvider, user: { id: string; label: string; name: string | null }): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`aivoy:personal-org:${user.id}`}))`);
    const [any] = await tx.select({ id: schema.memberships.organizationId }).from(schema.memberships).where(eq(schema.memberships.userId, user.id)).limit(1);
    if (any) return;
    await createOrganization(tx, keys, { name: user.name ? `${user.name}'s workspace` : 'Personal workspace', ownerUserId: user.id, ownerLabel: user.label });
  });
}
