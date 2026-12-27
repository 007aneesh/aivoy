import { eq, sql } from 'drizzle-orm';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import type { KeyProvider } from '@aivoy/secrets';
import { createOrganization } from '@/lib/services/organizations';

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
