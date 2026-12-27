import type { Role } from './rbac';

/** Who is signed in, as reported by the authentication provider. */
export interface Identity {
  /** `aivoy` or `dev`. */
  provider: string;
  /** Stable user id within the provider. */
  subject: string;
  email: string | null;
  name: string | null;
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
