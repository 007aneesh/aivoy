import 'server-only';
import type { AuthProvider, Identity } from '@aivoy/core';
import { devAuthEnabled, ownAuthEnabled } from './mode';

/** The single local user the dev provider signs everyone in as. */
export const DEV_IDENTITY: Identity = {
  provider: 'dev',
  subject: 'dev-user',
  email: 'dev@localhost',
  name: 'Local Developer',
  legacyOrg: null,
};

/**
 * Signs every request in as {@link DEV_IDENTITY}. Configuration refuses it
 * when NODE_ENV=production; this check is a second line of defence.
 */
export const devAuthProvider: AuthProvider = {
  name: 'dev',
  async currentIdentity() {
    if (process.env.NODE_ENV === 'production') throw new Error('The dev auth provider is disabled in production builds.');
    return DEV_IDENTITY;
  },
};

export const clerkAuthProvider: AuthProvider = {
  name: 'clerk',
  async currentIdentity() {
    // Loaded lazily so the dev provider runs without Clerk keys.
    const { auth, currentUser } = await import('@clerk/nextjs/server');
    const { userId, orgId, orgRole } = await auth();
    if (!userId) return null;
    const user = await currentUser();
    const email = user?.primaryEmailAddress?.emailAddress ?? user?.emailAddresses[0]?.emailAddress ?? null;
    return {
      provider: 'clerk',
      subject: userId,
      email,
      name: user?.fullName ?? null,
      legacyOrg: orgId ? { id: orgId, role: orgRole ?? null } : null,
    };
  },
};

export const ownAuthProvider: AuthProvider = {
  name: 'aivoy',
  async currentIdentity() {
    const [{ headers }, { getOwnAuth }] = await Promise.all([import('next/headers'), import('./own')]);
    const user = await getOwnAuth().currentUser(await headers());
    return user && { provider: 'aivoy', subject: user.id, email: user.email, name: user.name, legacyOrg: null };
  },
};

export function getAuthProvider(): AuthProvider {
  if (ownAuthEnabled()) return ownAuthProvider;
  return devAuthEnabled() ? devAuthProvider : clerkAuthProvider;
}
