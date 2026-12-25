import { describe, expect, it } from 'vitest';
import { ACTIONS, ROLES, authorize, isRole, memberChangeBlocked, releaseActionFor, type Action, type Role } from './rbac';

// The expected matrix, written out independently of the implementation.
const EXPECTED: Record<Role, Action[]> = {
  owner: [...ACTIONS],
  admin: ACTIONS.filter((a) => a !== 'org.manage'),
  editor: ['assistant.edit', 'knowledge.edit', 'release.development', 'playground.use', 'usage.read', 'config.read'],
  analyst: ['usage.read', 'audit.read', 'config.read'],
  viewer: ['config.read'],
};

describe('authorize', () => {
  for (const role of ROLES) {
    for (const action of ACTIONS) {
      const allowed = EXPECTED[role].includes(action);
      it(`${role} ${allowed ? 'may' : 'may not'} ${action}`, () => {
        expect(authorize(role, action)).toBe(allowed);
      });
    }
  }
});

describe('isRole', () => {
  it('accepts known roles only', () => {
    expect(isRole('editor')).toBe(true);
    expect(isRole('superadmin')).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });
});

describe('memberChangeBlocked', () => {
  const base = { actorUserId: 'u1', targetUserId: 'u2', ownerCount: 2 } as const;

  it('lets an admin change an editor to analyst', () => {
    expect(memberChangeBlocked({ ...base, actorRole: 'admin', targetRole: 'editor', nextRole: 'analyst' })).toBeNull();
  });
  it('refuses an editor managing members', () => {
    expect(memberChangeBlocked({ ...base, actorRole: 'editor', targetRole: 'viewer', nextRole: 'analyst' })).toMatch(/permission/);
  });
  it('refuses an admin touching an owner', () => {
    expect(memberChangeBlocked({ ...base, actorRole: 'admin', targetRole: 'owner', nextRole: 'admin' })).toMatch(/Only an owner/);
    expect(memberChangeBlocked({ ...base, actorRole: 'admin', targetRole: 'owner', nextRole: null })).toMatch(/Only an owner/);
  });
  it('refuses an admin granting owner', () => {
    expect(memberChangeBlocked({ ...base, actorRole: 'admin', targetRole: 'editor', nextRole: 'owner' })).toMatch(/Only an owner/);
  });
  it('refuses changing your own role', () => {
    expect(memberChangeBlocked({ ...base, targetUserId: 'u1', actorRole: 'owner', targetRole: 'owner', nextRole: 'admin' })).toMatch(/own role/);
  });
  it('refuses demoting or removing the last owner', () => {
    expect(memberChangeBlocked({ ...base, ownerCount: 1, actorRole: 'owner', targetRole: 'owner', nextRole: 'admin' })).toMatch(/at least one owner/);
    expect(memberChangeBlocked({ ...base, targetUserId: 'u1', ownerCount: 1, actorRole: 'owner', targetRole: 'owner', nextRole: null })).toMatch(/at least one owner/);
  });
  it('lets an owner leave when another owner exists', () => {
    expect(memberChangeBlocked({ ...base, targetUserId: 'u1', actorRole: 'owner', targetRole: 'owner', nextRole: null })).toBeNull();
  });
});

describe('releaseActionFor', () => {
  it('maps environments to release actions', () => {
    expect(releaseActionFor('production')).toBe('release.production');
    expect(releaseActionFor('development')).toBe('release.development');
  });
});
