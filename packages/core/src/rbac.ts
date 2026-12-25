export const ROLES = ['owner', 'admin', 'editor', 'analyst', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  'org.manage',
  'members.manage',
  'credentials.manage',
  'keys.manage',
  'limits.manage',
  'webhook_secret.rotate',
  'assistant.edit',
  'knowledge.edit',
  'release.development',
  'release.production',
  'playground.use',
  'usage.read',
  'audit.read',
  'config.read',
] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * The permission matrix. One place, one reading: a role may perform an
 * action only when it is listed here. docs/architecture/m2-plan.md mirrors it.
 */
const MATRIX: Record<Action, readonly Role[]> = {
  'org.manage': ['owner'],
  'members.manage': ['owner', 'admin'],
  'credentials.manage': ['owner', 'admin'],
  // Publishable keys, their limits and identity signing keys.
  'keys.manage': ['owner', 'admin'],
  // Organization-wide rate limits and caps.
  'limits.manage': ['owner', 'admin'],
  'webhook_secret.rotate': ['owner', 'admin'],
  'assistant.edit': ['owner', 'admin', 'editor'],
  // Collections, sources and documents. Creating a collection uses a credential but never reveals it.
  'knowledge.edit': ['owner', 'admin', 'editor'],
  'release.development': ['owner', 'admin', 'editor'],
  'release.production': ['owner', 'admin'],
  'playground.use': ['owner', 'admin', 'editor'],
  'usage.read': ['owner', 'admin', 'editor', 'analyst'],
  'audit.read': ['owner', 'admin', 'analyst'],
  'config.read': ['owner', 'admin', 'editor', 'analyst', 'viewer'],
};

export function authorize(role: Role, action: Action): boolean {
  return MATRIX[action].includes(role);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Thrown by `requirePermission` when the actor's role lacks the action. */
export class ForbiddenError extends Error {
  readonly action: Action;
  constructor(action: Action, message = `You do not have permission to do this (${action}).`) {
    super(message);
    this.name = 'ForbiddenError';
    this.action = action;
  }
}

/**
 * Rules for changing someone's role or removing them, beyond `members.manage`:
 * - only an owner may grant `owner`, or change or remove an owner;
 * - nobody changes their own role (ask another owner or admin);
 * - the last owner can neither be demoted nor removed.
 * Returns a reason string when the change is not allowed, otherwise null.
 */
export function memberChangeBlocked(input: {
  actorRole: Role;
  actorUserId: string;
  targetUserId: string;
  targetRole: Role;
  /** New role, or null when removing the member. */
  nextRole: Role | null;
  ownerCount: number;
}): string | null {
  const { actorRole, actorUserId, targetUserId, targetRole, nextRole, ownerCount } = input;
  if (!authorize(actorRole, 'members.manage')) return 'You do not have permission to manage members.';
  if (actorUserId === targetUserId && nextRole !== null) return 'You cannot change your own role.';
  if ((targetRole === 'owner' || nextRole === 'owner') && actorRole !== 'owner') {
    return 'Only an owner can grant, change or remove the owner role.';
  }
  if (targetRole === 'owner' && nextRole !== 'owner' && ownerCount <= 1) {
    return 'An organization needs at least one owner. Make someone else an owner first.';
  }
  return null;
}

/** Which release action an environment needs. */
export function releaseActionFor(environmentSlug: string): Action {
  return environmentSlug === 'production' ? 'release.production' : 'release.development';
}
