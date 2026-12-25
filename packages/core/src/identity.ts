import type { Role } from './rbac';

/** Who is signed in, as reported by the authentication provider. */
export interface Identity {
  /** `clerk`, `dev`, later `better-auth`. */
  provider: string;
  /** Stable user id within the provider. */
  subject: string;
  email: string | null;
  name: string | null;
  /**
   * Provider-specific hints for bridging v1 organizations. The Clerk adapter
   * sets the active Clerk org id and the user's role in it.
   */
  legacyOrg?: { id: string; role: string | null } | null;
}

/**
 * Port for console authentication. Adapters only answer "who is this"; aivoy
 * owns organizations, memberships and roles.
 */
export interface AuthProvider {
  name: string;
  /** The signed-in identity for the current request, or null when signed out. */
  currentIdentity(): Promise<Identity | null>;
}

/** The resolved actor for one console request. */
export interface Actor {
  userId: string;
  organizationId: string;
  role: Role;
}
