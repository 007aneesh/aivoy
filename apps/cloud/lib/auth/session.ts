import 'server-only';
import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { and, eq } from 'drizzle-orm';
import { type Action } from '@aivoy/core';
import { schema } from '@aivoy/db';
import { getContainer } from '@/lib/container';
import { can, listOrganizationsForUser, upsertUser, type OrganizationSummary, type ServiceActor } from '@/lib/services';
import { bridgeLegacyClerkOrg, ensurePersonalOrganization } from './bridge';
import { getAuthProvider } from './providers';

export const ACTIVE_ORG_COOKIE = 'aivoy_org';
const LAST_SEEN_REFRESH_MS = 5 * 60 * 1000;

export interface Session {
  user: { id: string; email: string | null; name: string | null };
  actor: ServiceActor;
  organizations: OrganizationSummary[];
  activeOrganization: OrganizationSummary;
  authProvider: string;
}

/**
 * Resolves the signed-in user and their active organization for this
 * request. Redirects to sign-in when signed out. The active organization is
 * the `aivoy_org` cookie when it names one of the user's memberships, else
 * the Clerk org they just bridged from, else their first organization.
 * Memoized per request.
 */
export const requireSession = cache(async (): Promise<Session> => {
  const provider = getAuthProvider();
  const identity = await provider.currentIdentity();
  if (!identity) redirect('/sign-in');

  const { db, keys } = getContainer();
  // Write the user row only when it is new or stale, not on every request.
  const [known] = await db
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.authProvider, identity.provider), eq(schema.users.authSubject, identity.subject)))
    .limit(1);
  const fresh =
    known &&
    known.email === identity.email &&
    (identity.name === null || known.name === identity.name) &&
    known.lastSeenAt &&
    Date.now() - known.lastSeenAt.getTime() < LAST_SEEN_REFRESH_MS;
  const user = fresh ? known : await upsertUser(db, identity);
  const label = user.email ?? user.name ?? user.id;

  const bridgedOrgId = await bridgeLegacyClerkOrg(db, { id: user.id, label }, identity);
  let organizations = await listOrganizationsForUser(db, user.id);
  if (organizations.length === 0) {
    await ensurePersonalOrganization(db, keys, { id: user.id, label, name: user.name });
    organizations = await listOrganizationsForUser(db, user.id);
  }

  const cookieOrgId = (await cookies()).get(ACTIVE_ORG_COOKIE)?.value;
  const active =
    organizations.find((o) => o.id === cookieOrgId) ?? organizations.find((o) => o.id === bridgedOrgId) ?? organizations[0]!;

  const h = await headers();
  return {
    user: { id: user.id, email: user.email, name: user.name },
    actor: {
      userId: user.id,
      organizationId: active.id,
      role: active.role,
      label,
      ip: h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || null,
      userAgent: h.get('user-agent'),
    },
    organizations,
    activeOrganization: active,
    authProvider: provider.name,
  };
});

/** {@link requireSession}, then throws `ForbiddenError` unless the role allows `action`. */
export async function requirePermission(action: Action): Promise<Session> {
  const session = await requireSession();
  can(session.actor, action);
  return session;
}
