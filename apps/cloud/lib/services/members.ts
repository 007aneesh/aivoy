import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import { isRole, memberChangeBlocked, type Role } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { recordAudit } from './audit';
import { can, ServiceError, type DbOrTx, type ServiceActor, type Tx } from './types';

export interface MemberView {
  userId: string;
  email: string | null;
  name: string | null;
  role: Role;
  joinedAt: Date;
  lastSeenAt: Date | null;
}

export async function listMembers(db: DbOrTx, actor: ServiceActor): Promise<MemberView[]> {
  can(actor, 'config.read');
  return db
    .select({
      userId: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.memberships.role,
      joinedAt: schema.memberships.createdAt,
      lastSeenAt: schema.users.lastSeenAt,
    })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(eq(schema.memberships.organizationId, actor.organizationId))
    .orderBy(asc(schema.memberships.createdAt));
}

/** Locks the organization's memberships so concurrent role changes cannot leave it without an owner. */
async function lockMembers(tx: Tx, organizationId: string) {
  return tx
    .select({ userId: schema.memberships.userId, role: schema.memberships.role })
    .from(schema.memberships)
    .where(eq(schema.memberships.organizationId, organizationId))
    .for('update');
}

/** Changes a member's role (`nextRole`) or removes them (`null`). Applies the owner rules in `@aivoy/core`. */
export async function changeMember(db: Db, actor: ServiceActor, targetUserId: string, nextRole: Role | null): Promise<void> {
  if (nextRole !== null && !isRole(nextRole)) throw new ServiceError('Unknown role.');
  // Leaving is allowed for everyone; anything else needs members.manage.
  const leaving = nextRole === null && targetUserId === actor.userId;
  if (!leaving) can(actor, 'members.manage');
  await db.transaction(async (tx) => {
    const members = await lockMembers(tx, actor.organizationId);
    const target = members.find((m) => m.userId === targetUserId);
    if (!target) throw new ServiceError('That person is not a member of this organization.', 404);
    const ownerCount = members.filter((m) => m.role === 'owner').length;
    const blocked = memberChangeBlocked({
      // A member leaving acts with owner-level rights over themselves only.
      actorRole: leaving ? (target.role === 'owner' ? 'owner' : 'admin') : actor.role,
      actorUserId: actor.userId,
      targetUserId,
      targetRole: target.role,
      nextRole,
      ownerCount,
    });
    if (blocked) throw new ServiceError(blocked, 409);
    if (nextRole === null) {
      await tx
        .delete(schema.memberships)
        .where(and(eq(schema.memberships.organizationId, actor.organizationId), eq(schema.memberships.userId, targetUserId)));
    } else {
      await tx
        .update(schema.memberships)
        .set({ role: nextRole })
        .where(and(eq(schema.memberships.organizationId, actor.organizationId), eq(schema.memberships.userId, targetUserId)));
    }
    await recordAudit(tx, actor, {
      action: nextRole === null ? (leaving ? 'member.left' : 'member.removed') : 'member.role_changed',
      targetType: 'user',
      targetId: targetUserId,
      metadata: { from: target.role, to: nextRole },
    });
  });
}

// ---- Invites ---------------------------------------------------------------

const INVITE_PREFIX = 'inv_';
export const INVITE_TTL_DAYS = 7;

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface InviteView {
  id: string;
  role: Role;
  expiresAt: Date;
  createdAt: Date;
}

/** Creates a shareable invite and returns its token once. Only the hash is stored. */
export async function createInvite(db: Db, actor: ServiceActor, role: Role): Promise<{ id: string; token: string; expiresAt: Date }> {
  can(actor, 'members.manage');
  if (!isRole(role)) throw new ServiceError('Unknown role.');
  if (role === 'owner' && actor.role !== 'owner') throw new ServiceError('Only an owner can invite another owner.', 409);
  const token = `${INVITE_PREFIX}${randomBytes(24).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.invites)
      .values({ organizationId: actor.organizationId, tokenHash: hashInviteToken(token), role, createdBy: actor.userId, expiresAt })
      .returning({ id: schema.invites.id });
    await recordAudit(tx, actor, { action: 'invite.created', targetType: 'invite', targetId: row!.id, metadata: { role, expiresAt: expiresAt.toISOString() } });
    return { id: row!.id, token, expiresAt };
  });
}

/** Open invites: not accepted, not revoked, not expired. */
export async function listInvites(db: DbOrTx, actor: ServiceActor): Promise<InviteView[]> {
  can(actor, 'members.manage');
  return db
    .select({ id: schema.invites.id, role: schema.invites.role, expiresAt: schema.invites.expiresAt, createdAt: schema.invites.createdAt })
    .from(schema.invites)
    .where(
      and(
        eq(schema.invites.organizationId, actor.organizationId),
        isNull(schema.invites.acceptedAt),
        isNull(schema.invites.revokedAt),
        // Same clock as createInvite and acceptInvite, so a listed invite is always acceptable.
        gt(schema.invites.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(schema.invites.createdAt));
}

export async function revokeInvite(db: Db, actor: ServiceActor, inviteId: string): Promise<void> {
  can(actor, 'members.manage');
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(schema.invites)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.invites.id, inviteId), eq(schema.invites.organizationId, actor.organizationId), isNull(schema.invites.acceptedAt), isNull(schema.invites.revokedAt)))
      .returning({ role: schema.invites.role });
    if (!row) throw new ServiceError('Invite not found or already used.', 404);
    await recordAudit(tx, actor, { action: 'invite.revoked', targetType: 'invite', targetId: inviteId, metadata: { role: row.role } });
  });
}

/** Details shown on the accept page before the user commits. */
export async function previewInvite(db: DbOrTx, token: string): Promise<{ organizationName: string; role: Role } | null> {
  const [row] = await db
    .select({ name: schema.organizations.name, role: schema.invites.role, expiresAt: schema.invites.expiresAt, acceptedAt: schema.invites.acceptedAt, revokedAt: schema.invites.revokedAt })
    .from(schema.invites)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.invites.organizationId))
    .where(eq(schema.invites.tokenHash, hashInviteToken(token)))
    .limit(1);
  if (!row || row.acceptedAt || row.revokedAt || row.expiresAt <= new Date()) return null;
  return { organizationName: row.name, role: row.role };
}

/**
 * Accepts an invite for `user`. One use only. A user who is already a member
 * keeps their current role. Returns the organization id.
 */
export async function acceptInvite(db: Db, user: { id: string; label: string }, token: string, meta: { ip?: string | null; userAgent?: string | null } = {}): Promise<string> {
  return db.transaction(async (tx) => {
    const [invite] = await tx.select().from(schema.invites).where(eq(schema.invites.tokenHash, hashInviteToken(token))).for('update');
    if (!invite || invite.revokedAt) throw new ServiceError('This invite link is not valid.', 404);
    if (invite.acceptedAt) throw new ServiceError('This invite link has already been used.', 410);
    if (invite.expiresAt <= new Date()) throw new ServiceError('This invite link has expired. Ask for a new one.', 410);
    await tx.update(schema.invites).set({ acceptedAt: new Date(), acceptedBy: user.id }).where(eq(schema.invites.id, invite.id));
    const inserted = await tx
      .insert(schema.memberships)
      .values({ organizationId: invite.organizationId, userId: user.id, role: invite.role })
      .onConflictDoNothing()
      .returning({ role: schema.memberships.role });
    await recordAudit(
      tx,
      { userId: user.id, organizationId: invite.organizationId, role: invite.role, label: user.label, ...meta },
      { action: inserted.length ? 'invite.accepted' : 'invite.accepted_existing_member', targetType: 'invite', targetId: invite.id, metadata: { role: invite.role } },
    );
    return invite.organizationId;
  });
}
