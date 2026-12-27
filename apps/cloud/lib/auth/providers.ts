import 'server-only';
import type { AuthProvider, Identity } from '@aivoy/core';
import { devAuthEnabled } from './mode';

/** The single local user the dev provider signs everyone in as. */
export const DEV_IDENTITY: Identity = {
  provider: 'dev',
  subject: 'dev-user',
  email: 'dev@localhost',
  name: 'Local Developer',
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

export const ownAuthProvider: AuthProvider = {
  name: 'aivoy',
  async currentIdentity() {
    const [{ headers }, { getOwnAuth }] = await Promise.all([import('next/headers'), import('./own')]);
    const user = await getOwnAuth().currentUser(await headers());
    return user && { provider: 'aivoy', subject: user.id, email: user.email, name: user.name };
  },
};

export function getAuthProvider(): AuthProvider {
  return devAuthEnabled() ? devAuthProvider : ownAuthProvider;
}
