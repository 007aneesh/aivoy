import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Role } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import type { Identity } from '@aivoy/core';
import { openWebhookSecret, sealWebhookSecret, type KeyProvider } from '@aivoy/secrets';
import { recordAudit } from './audit';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

export const ENVIRONMENTS = [
  { slug: 'development', name: 'Development' },
  { slug: 'production', name: 'Production' },
] as const;
export type EnvironmentSlug = (typeof ENVIRONMENTS)[number]['slug'];

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

/**
 * Finds or creates the user for a signed-in identity and refreshes their
 * email, name and last-seen time.
 */
export async function upsertUser(db: DbOrTx, identity: Identity): Promise<typeof schema.users.$inferSelect> {
  const [row] = await db
    .insert(schema.users)
    .values({
      authProvider: identity.provider,
      authSubject: identity.subject,
      email: identity.email,
      name: identity.name,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [schema.users.authProvider, schema.users.authSubject],
      set: {
        email: sql`coalesce(excluded.email, ${schema.users.email})`,
        name: sql`coalesce(excluded.name, ${schema.users.name})`,
        lastSeenAt: sql`excluded.last_seen_at`,
      },
    })
    .returning();
  return row!;
}

/**
 * Creates an organization with both environments, an empty draft and its
 * owner, in one transaction. Nothing is published yet.
 */
export async function createOrganization(
  db: DbOrTx,
  keys: KeyProvider,
  input: { name: string; ownerUserId: string; ownerLabel: string; legacyClerkOrgId?: string | null },
): Promise<typeof schema.organizations.$inferSelect> {
  const name = input.name.trim();
  if (!name || name.length > 80) throw new ServiceError('Organization name must be 1 to 80 characters.');
  // The secret is sealed to the organization's id, so the id is chosen here.
  const id = randomUUID();
  const secret = await sealWebhookSecret(keys, id, generateWebhookSecret());
  // Inside a caller's transaction this becomes a savepoint.
  return (db as Db).transaction(async (tx) => {
    const [org] = await tx
      .insert(schema.organizations)
      .values({ id, name, legacyClerkOrgId: input.legacyClerkOrgId ?? null, ...secret })
      .returning();
    await tx.insert(schema.environments).values(ENVIRONMENTS.map((e) => ({ organizationId: org!.id, ...e })));
    await tx.insert(schema.assistants).values({ organizationId: org!.id, name: 'Ask Aivoy', updatedBy: input.ownerUserId });
    await tx.insert(schema.memberships).values({ organizationId: org!.id, userId: input.ownerUserId, role: 'owner' });
    await recordAudit(
      tx,
      { userId: input.ownerUserId, organizationId: org!.id, role: 'owner', label: input.ownerLabel },
      { action: 'organization.created', targetType: 'organization', targetId: org!.id, metadata: { name } },
    );
    return org!;
  });
}

export interface OrganizationSummary {
  id: string;
  name: string;
  role: Role;
}

/** Every organization the user belongs to, oldest membership first. */
export async function listOrganizationsForUser(db: DbOrTx, userId: string): Promise<OrganizationSummary[]> {
  return db
    .select({ id: schema.organizations.id, name: schema.organizations.name, role: schema.memberships.role })
    .from(schema.memberships)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.memberships.organizationId))
    .where(eq(schema.memberships.userId, userId))
    .orderBy(asc(schema.memberships.createdAt), asc(schema.organizations.name));
}

export async function getMembershipRole(db: DbOrTx, organizationId: string, userId: string): Promise<Role | null> {
  const [row] = await db
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.organizationId, organizationId), eq(schema.memberships.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

export async function getOrganization(db: DbOrTx, actor: ServiceActor) {
  const [org] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, actor.organizationId)).limit(1);
  if (!org) throw new ServiceError('Organization not found.', 404);
  return org;
}

export async function renameOrganization(db: Db, actor: ServiceActor, name: string): Promise<void> {
  can(actor, 'org.manage');
  const next = name.trim();
  if (!next || next.length > 80) throw new ServiceError('Organization name must be 1 to 80 characters.');
  await db.transaction(async (tx) => {
    const [prev] = await tx
      .select({ name: schema.organizations.name })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, actor.organizationId))
      .for('update');
    await tx.update(schema.organizations).set({ name: next }).where(eq(schema.organizations.id, actor.organizationId));
    await recordAudit(tx, actor, {
      action: 'organization.renamed',
      targetType: 'organization',
      targetId: actor.organizationId,
      metadata: { from: prev?.name, to: next },
    });
  });
}

/** Replaces the webhook signing secret and returns the new value once. */
export async function rotateWebhookSecret(db: Db, keys: KeyProvider, actor: ServiceActor): Promise<string> {
  can(actor, 'webhook_secret.rotate');
  const secret = generateWebhookSecret();
  const sealed = await sealWebhookSecret(keys, actor.organizationId, secret);
  await db.transaction(async (tx) => {
    await tx.update(schema.organizations).set(sealed).where(eq(schema.organizations.id, actor.organizationId));
    await recordAudit(tx, actor, { action: 'webhook_secret.rotated', targetType: 'organization', targetId: actor.organizationId });
  });
  return secret;
}

/** The current webhook signing secret, for whoever may rotate it. Every look is in the audit log. */
export async function revealWebhookSecret(db: Db, keys: KeyProvider, actor: ServiceActor): Promise<string> {
  can(actor, 'webhook_secret.rotate');
  const secret = await openWebhookSecret(keys, await getOrganization(db, actor));
  await recordAudit(db, actor, { action: 'webhook_secret.revealed', targetType: 'organization', targetId: actor.organizationId });
  return secret;
}

export async function listEnvironments(db: DbOrTx, organizationId: string) {
  return db
    .select()
    .from(schema.environments)
    .where(eq(schema.environments.organizationId, organizationId))
    .orderBy(asc(schema.environments.createdAt), asc(schema.environments.slug));
}
