/**
 * Bridging v1 Clerk organizations and creating personal organizations.
 * Needs TEST_DATABASE_URL; skipped when unset.
 */
import { schema, type Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeLegacyClerkOrg, ensurePersonalOrganization, roleFromClerk } from '@/lib/auth/bridge';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 9).toString('base64') });

describe('roleFromClerk', () => {
  it('maps org:admin to admin and everything else to editor', () => {
    expect(roleFromClerk('org:admin')).toBe('admin');
    expect(roleFromClerk('org:member')).toBe('editor');
    expect(roleFromClerk(null)).toBe('editor');
  });
});

describe.skipIf(!TEST_DATABASE_URL)('legacy Clerk bridge', () => {
  let database: Database;
  let db: Database['db'];
  let orgId: string;

  const clerk = (subject: string, role: string | null, orgClerkId = 'org_legacy') =>
    ({ provider: 'clerk', subject, email: `${subject}@example.com`, name: null, legacyOrg: { id: orgClerkId, role } }) as const;

  beforeAll(async () => {
    database = await freshDatabase('bridge');
    db = database.db;
    // A v1 team organization after migration 0005: no members.
    const [org] = await db.insert(schema.organizations).values({ name: 'Legacy Team', legacyClerkOrgId: 'org_legacy', webhookSigningSecret: 'whsec_x' }).returning();
    orgId = org!.id;
  });

  afterAll(async () => {
    await database?.close();
  });

  async function bridge(subject: string, role: string | null, orgClerkId?: string) {
    const identity = clerk(subject, role, orgClerkId);
    const user = await svc.upsertUser(db, identity);
    return { user, orgId: await bridgeLegacyClerkOrg(db, { id: user.id, label: identity.email }, identity) };
  }

  it('makes a member editor and leaves the owner slot open', async () => {
    const { user, orgId: bridged } = await bridge('user_member', 'org:member');
    expect(bridged).toBe(orgId);
    expect(await svc.getMembershipRole(db, orgId, user.id)).toBe('editor');
  });

  it('makes the first admin owner, and later admins admin', async () => {
    const first = await bridge('user_admin1', 'org:admin');
    const second = await bridge('user_admin2', 'org:admin');
    expect(await svc.getMembershipRole(db, orgId, first.user.id)).toBe('owner');
    expect(await svc.getMembershipRole(db, orgId, second.user.id)).toBe('admin');
  });

  it('bridges once: a later role in Clerk does not change the aivoy role', async () => {
    const again = await bridge('user_member', 'org:admin');
    expect(await svc.getMembershipRole(db, orgId, again.user.id)).toBe('editor');
  });

  it('ignores Clerk orgs aivoy does not know and non-Clerk identities', async () => {
    expect((await bridge('user_x', 'org:admin', 'org_unknown')).orgId).toBeNull();
    const dev = await svc.upsertUser(db, { provider: 'dev', subject: 'd', email: null, name: null });
    expect(await bridgeLegacyClerkOrg(db, { id: dev.id, label: 'd' }, { provider: 'dev', subject: 'd', email: null, name: null, legacyOrg: { id: 'org_legacy', role: 'org:admin' } })).toBeNull();
  });

  it('audits each bridged membership', async () => {
    const rows = await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).where(eq(schema.auditEvents.organizationId, orgId));
    expect(rows.filter((r) => r.action === 'member.bridged_from_clerk')).toHaveLength(3);
  });

  it('creates exactly one personal organization under concurrent first requests', async () => {
    const user = await svc.upsertUser(db, { provider: 'dev', subject: 'newcomer', email: 'new@example.com', name: 'Nia' });
    await Promise.all([1, 2, 3].map(() => ensurePersonalOrganization(db, keys, { id: user.id, label: 'new@example.com', name: 'Nia' })));
    const orgs = await svc.listOrganizationsForUser(db, user.id);
    expect(orgs).toEqual([expect.objectContaining({ name: "Nia's workspace", role: 'owner' })]);
  });
});
