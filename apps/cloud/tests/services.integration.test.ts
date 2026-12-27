/**
 * Console services against a real Postgres. Needs TEST_DATABASE_URL; skipped when unset.
 */
import { ForbiddenError, type Role } from '@aivoy/core';
import { schema, type Database } from '@aivoy/db';
import { activeSnapshot, openCredential } from '@aivoy/runtime-core';
import { decryptSecret, identityKeyAad, LocalKeyProvider, openWebhookSecret } from '@aivoy/secrets';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 9).toString('base64') });

describe.skipIf(!TEST_DATABASE_URL)('console services', () => {
  let database: Database;
  let db: Database['db'];
  let orgId: string;
  const users: Record<string, string> = {};
  const as = (name: string, role: Role): svc.ServiceActor => ({ userId: users[name]!, organizationId: orgId, role, label: `${name}@example.com` });

  async function user(name: string) {
    const u = await svc.upsertUser(db, { provider: 'dev', subject: name, email: `${name}@example.com`, name });
    users[name] = u.id;
    return u;
  }

  async function auditActions() {
    const rows = await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).where(eq(schema.auditEvents.organizationId, orgId)).orderBy(schema.auditEvents.id);
    return rows.map((r) => r.action);
  }

  beforeAll(async () => {
    database = await freshDatabase('services');
    db = database.db;
    for (const n of ['olive', 'adam', 'eddie', 'ana', 'vic', 'newbie']) await user(n);
    const org = await svc.createOrganization(db, keys, { name: 'Acme', ownerUserId: users.olive!, ownerLabel: 'olive@example.com' });
    orgId = org.id;
    for (const [n, role] of [['adam', 'admin'], ['eddie', 'editor'], ['ana', 'analyst'], ['vic', 'viewer']] as const) {
      await db.insert(schema.memberships).values({ organizationId: orgId, userId: users[n]!, role });
    }
  });

  afterAll(async () => {
    await database?.close();
  });

  describe('organizations', () => {
    it('creates both environments, a draft and an owner, with nothing published', async () => {
      const envs = await svc.listEnvironments(db, orgId);
      expect(envs.map((e) => [e.slug, e.activeVersionId])).toEqual([
        ['development', null],
        ['production', null],
      ]);
      expect((await svc.getDraft(db, orgId))?.name).toBe('Ask Aivoy');
      expect(await svc.getMembershipRole(db, orgId, users.olive!)).toBe('owner');
      expect((await svc.listOrganizationsForUser(db, users.olive!)).map((o) => o.name)).toEqual(['Acme']);
    });

    it('keeps upsertUser idempotent and refreshes the email', async () => {
      const again = await svc.upsertUser(db, { provider: 'dev', subject: 'olive', email: 'olive@new.example', name: null });
      expect(again.id).toBe(users.olive);
      expect(again.email).toBe('olive@new.example');
      expect(again.name).toBe('olive');
    });

    it('lets only the owner rename', async () => {
      await expect(svc.renameOrganization(db, as('adam', 'admin'), 'X')).rejects.toBeInstanceOf(ForbiddenError);
      await svc.renameOrganization(db, as('olive', 'owner'), 'Acme Inc');
      expect((await svc.getOrganization(db, as('olive', 'owner'))).name).toBe('Acme Inc');
    });
  });

  describe('webhook signing secret', () => {
    const row = async () => (await db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0]!;

    it('is stored encrypted from the start, and shown only to owners and admins, on the record', async () => {
      const org = await row();
      expect(org.webhookSigningSecret).not.toMatch(/^whsec_/);
      expect(org.webhookKeyId).toBe(keys.currentKeyId());
      for (const role of ['editor', 'analyst', 'viewer'] as const) await expect(svc.revealWebhookSecret(db, keys, as('eddie', role))).rejects.toBeInstanceOf(ForbiddenError);
      expect(await auditActions()).not.toContain('webhook_secret.revealed');
      const secret = await svc.revealWebhookSecret(db, keys, as('adam', 'admin'));
      expect(secret).toMatch(/^whsec_[\w-]{43}$/);
      expect(await openWebhookSecret(keys, org)).toBe(secret);
      const [entry] = await svc.listAudit(db, as('olive', 'owner'));
      expect(entry).toMatchObject({ action: 'webhook_secret.revealed', actorLabel: 'adam@example.com' });
      expect(JSON.stringify(entry)).not.toContain(secret);
    });

    it('stays encrypted when rotated, and replaces the old secret', async () => {
      const before = await svc.revealWebhookSecret(db, keys, as('olive', 'owner'));
      await expect(svc.rotateWebhookSecret(db, keys, as('eddie', 'editor'))).rejects.toBeInstanceOf(ForbiddenError);
      const next = await svc.rotateWebhookSecret(db, keys, as('adam', 'admin'));
      expect(next).not.toBe(before);
      expect(JSON.stringify(await row())).not.toContain(next);
      expect(await svc.revealWebhookSecret(db, keys, as('olive', 'owner'))).toBe(next);
    });

    it('still reveals a secret from before encryption', async () => {
      const saved = await row();
      await db.update(schema.organizations).set({ webhookSigningSecret: 'whsec_old', webhookWrappedKey: null, webhookKeyProvider: null, webhookKeyId: null }).where(eq(schema.organizations.id, orgId));
      expect(await svc.revealWebhookSecret(db, keys, as('olive', 'owner'))).toBe('whsec_old');
      await db.update(schema.organizations).set(saved).where(eq(schema.organizations.id, orgId));
    });
  });

  describe('credentials', () => {
    let credId: string;
    it('stores keys as envelopes bound to the organization and never in the audit log', async () => {
      await expect(svc.createCredential(db, keys, as('eddie', 'editor'), { provider: 'openai', label: 'x', apiKey: 'sk-test-0001', model: 'm', baseUrl: null })).rejects.toBeInstanceOf(ForbiddenError);
      credId = await svc.createCredential(db, keys, as('adam', 'admin'), { provider: 'openai', label: 'Main', apiKey: 'sk-test-secret-123456', model: 'gpt-4o-mini', baseUrl: null });
      const [row] = await db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, credId));
      expect(row!.wrappedKey).not.toBeNull();
      expect(row!.keyId).toBe(keys.currentKeyId());
      expect(row!.encryptedKey).not.toContain('sk-test');
      expect((await openCredential(db, keys, orgId, credId))?.apiKey).toBe('sk-test-secret-123456');
      expect(await openCredential(db, keys, '00000000-0000-4000-8000-000000000000', credId)).toBeNull();
      const audit = JSON.stringify(await svc.listAudit(db, as('olive', 'owner')));
      expect(audit).toContain('credential.created');
      expect(audit).not.toContain('sk-test-secret-123456');
    });

    it('exposes credentials to viewers without secrets', async () => {
      const list = await svc.listCredentials(db, as('vic', 'viewer'));
      expect(list).toHaveLength(1);
      expect(JSON.stringify(list)).not.toMatch(/sk-test|encrypted|wrapped/i);
    });

    it('changes the model of a saved account, and records it', async () => {
      await expect(svc.changeModel(db, as('eddie', 'editor'), credId, 'gpt-4.1')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.changeModel(db, { ...as('adam', 'admin'), organizationId: '00000000-0000-4000-8000-000000000000' }, credId, 'gpt-4.1')).rejects.toMatchObject({ status: 404 });
      await svc.changeModel(db, as('adam', 'admin'), credId, 'gpt-4.1');
      expect((await svc.listCredentials(db, as('vic', 'viewer')))[0]!.model).toBe('gpt-4.1');
      const changes = async () => (await svc.listAudit(db, as('olive', 'owner'))).filter((a) => a.action === 'credential.model_changed');
      expect((await changes())[0]!.metadata).toMatchObject({ from: 'gpt-4o-mini', to: 'gpt-4.1' });
      await svc.changeModel(db, as('adam', 'admin'), credId, 'gpt-4.1');
      expect(await changes()).toHaveLength(1);
      expect((await openCredential(db, keys, orgId, credId))?.apiKey).toBe('sk-test-secret-123456');
      await svc.changeModel(db, as('adam', 'admin'), credId, 'gpt-4o-mini');
    });

    // Used by later tests.
    it('exists for the publish tests', () => expect(credId).toBeTruthy());
  });

  describe('draft, publish, promote and rollback', () => {
    it('refuses publish for an analyst and for an editor on production', async () => {
      await expect(svc.publish(db, as('ana', 'analyst'), 'development')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.publish(db, as('eddie', 'editor'), 'production')).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('publishes the draft as version 1 to development only', async () => {
      await svc.saveDraft(db, as('eddie', 'editor'), { name: 'Helper', greeting: 'Hi', systemPrompt: 'Be brief.', suggestedPrompts: [], providerCredentialId: null, avatarUrl: null, theme: {} });
      await svc.createTool(db, as('eddie', 'editor'), { name: 'lookup', description: 'Lookup', webhookUrl: 'https://hooks/l', inputSchema: { type: 'object' }, renderAs: null, enabled: true });
      const v1 = await svc.publish(db, as('eddie', 'editor'), 'development', 'first');
      expect(v1.version).toBe(1);
      // The environment id is what the console invalidates in every runtime's release cache.
      const envs = await svc.listEnvironments(db, orgId);
      expect(v1.environmentId).toBe(envs.find((e) => e.slug === 'development')!.id);
      const status = await svc.releaseStatus(db, as('vic', 'viewer'));
      expect(status.environments.map((e) => [e.slug, e.version, e.unpublishedChanges])).toEqual([
        ['development', 1, false],
        ['production', null, true],
      ]);
    });

    it('refuses to publish the same version twice to one environment', async () => {
      await expect(svc.publish(db, as('eddie', 'editor'), 'development')).rejects.toMatchObject({ status: 409 });
    });

    it('shows unpublished changes after a draft edit and publishes version 2', async () => {
      await svc.saveDraft(db, as('eddie', 'editor'), { name: 'Helper', greeting: 'Hello!', systemPrompt: 'Be brief.', suggestedPrompts: [], providerCredentialId: null, avatarUrl: null, theme: {} });
      const before = await svc.releaseStatus(db, as('eddie', 'editor'));
      expect(before.environments[0]!.changes.map((c) => c.summary)).toEqual(['greeting changed']);
      const v2 = await svc.publish(db, as('eddie', 'editor'), 'development');
      expect(v2.version).toBe(2);
    });

    it('promotes development to production and reuses the version for an identical publish', async () => {
      await expect(svc.promote(db, as('eddie', 'editor'))).rejects.toBeInstanceOf(ForbiddenError);
      await svc.promote(db, as('adam', 'admin'));
      const status = await svc.releaseStatus(db, as('adam', 'admin'));
      expect(status.environments.map((e) => e.version)).toEqual([2, 2]);
      await expect(svc.promote(db, as('adam', 'admin'))).rejects.toMatchObject({ status: 409 });
    });

    it('rolls production back immediately and leaves versions immutable', async () => {
      const versions = await svc.listVersions(db, as('vic', 'viewer'));
      expect(versions.map((v) => [v.version, v.liveIn])).toEqual([
        [2, ['development', 'production']],
        [1, []],
      ]);
      const v1 = versions.find((v) => v.version === 1)!;
      await expect(svc.rollback(db, as('eddie', 'editor'), 'production', v1.id)).rejects.toBeInstanceOf(ForbiddenError);
      await svc.rollback(db, as('adam', 'admin'), 'production', v1.id);
      const [prod] = (await svc.listEnvironments(db, orgId)).filter((e) => e.slug === 'production');
      const live = await activeSnapshot(db, prod!.id);
      expect(live?.version).toBe(1);
      expect(live?.snapshot.persona.greeting).toBe('Hi');
      expect(live?.snapshot.model?.credentialId).toBeTruthy();
      expect(live?.snapshot.tools.map((t) => t.name)).toEqual(['lookup']);
    });

    it('keeps the published model until someone publishes the new one', async () => {
      const [cred] = await svc.listCredentials(db, as('adam', 'admin'));
      await svc.changeModel(db, as('adam', 'admin'), cred!.id, 'gpt-4.1');
      const [prod] = (await svc.listEnvironments(db, orgId)).filter((e) => e.slug === 'production');
      expect((await activeSnapshot(db, prod!.id))?.snapshot.model?.model).toBe('gpt-4o-mini');
      const status = await svc.releaseStatus(db, as('adam', 'admin'));
      expect(status.environments[0]!.changes.map((c) => c.summary)).toEqual(['model: openai/gpt-4.1']);
      await svc.changeModel(db, as('adam', 'admin'), cred!.id, 'gpt-4o-mini');
    });

    it('refuses rollback to another organization’s version', async () => {
      await expect(svc.rollback(db, as('adam', 'admin'), 'production', '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 });
    });

    it('records every release with its previous version', async () => {
      const releases = await svc.listReleases(db, as('vic', 'viewer'));
      expect(releases.map((r) => [r.environment, r.action, r.version, r.previousVersion])).toEqual([
        ['production', 'rollback', 1, 2],
        ['production', 'promote', 2, null],
        ['development', 'publish', 2, 1],
        ['development', 'publish', 1, null],
      ]);
    });

    it('refuses deleting a credential a live version uses', async () => {
      const [cred] = await svc.listCredentials(db, as('adam', 'admin'));
      await expect(svc.deleteCredential(db, as('adam', 'admin'), cred!.id)).rejects.toThrow(/Development \(version 2\) and Production \(version 1\)/);
    });

    it('refuses publishing with no credential at all', async () => {
      const other = await svc.createOrganization(db, keys, { name: 'Empty', ownerUserId: users.newbie!, ownerLabel: 'newbie' });
      await expect(svc.publish(db, { userId: users.newbie!, organizationId: other.id, role: 'owner', label: 'newbie' }, 'development')).rejects.toThrow(/Add a provider credential/);
    });
  });

  describe('members and invites', () => {
    it('lets an admin invite an editor but not an owner', async () => {
      await expect(svc.createInvite(db, as('adam', 'admin'), 'owner')).rejects.toMatchObject({ status: 409 });
      await expect(svc.createInvite(db, as('eddie', 'editor'), 'viewer')).rejects.toBeInstanceOf(ForbiddenError);
      const invite = await svc.createInvite(db, as('adam', 'admin'), 'editor');
      expect(invite.token).toMatch(/^inv_/);
      const [stored] = await db.select().from(schema.invites).where(eq(schema.invites.id, invite.id));
      expect(stored!.tokenHash).toBe(svc.hashInviteToken(invite.token));
      expect(JSON.stringify(stored)).not.toContain(invite.token);
      expect(await svc.previewInvite(db, invite.token)).toEqual({ organizationName: 'Acme Inc', role: 'editor' });

      const newbie = { id: users.newbie!, label: 'newbie@example.com' };
      expect(await svc.acceptInvite(db, newbie, invite.token)).toBe(orgId);
      expect(await svc.getMembershipRole(db, orgId, users.newbie!)).toBe('editor');
      await expect(svc.acceptInvite(db, newbie, invite.token)).rejects.toMatchObject({ status: 410 });
      expect(await svc.previewInvite(db, invite.token)).toBeNull();
    });

    it('refuses revoked and expired invites', async () => {
      const revoked = await svc.createInvite(db, as('olive', 'owner'), 'viewer');
      await svc.revokeInvite(db, as('olive', 'owner'), revoked.id);
      await expect(svc.acceptInvite(db, { id: users.vic!, label: 'vic' }, revoked.token)).rejects.toMatchObject({ status: 404 });
      const expired = await svc.createInvite(db, as('olive', 'owner'), 'viewer');
      await db.update(schema.invites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.invites.id, expired.id));
      await expect(svc.acceptInvite(db, { id: users.vic!, label: 'vic' }, expired.token)).rejects.toMatchObject({ status: 410 });
      expect((await svc.listInvites(db, as('olive', 'owner'))).map((i) => i.id)).not.toContain(expired.id);
    });

    it('lists and accepts invites by the same clock, even when the database clock differs', async () => {
      const invite = await svc.createInvite(db, as('olive', 'owner'), 'viewer');
      // Thirty minutes left by the database clock, already past by the app clock.
      await db.update(schema.invites).set({ expiresAt: new Date(Date.now() + 30 * 60_000) }).where(eq(schema.invites.id, invite.id));
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 });
      try {
        expect((await svc.listInvites(db, as('olive', 'owner'))).map((i) => i.id)).not.toContain(invite.id);
        await expect(svc.acceptInvite(db, { id: users.vic!, label: 'vic' }, invite.token)).rejects.toMatchObject({ status: 410 });
      } finally {
        vi.useRealTimers();
      }
      await svc.revokeInvite(db, as('olive', 'owner'), invite.id);
    });

    it('enforces owner rules on role changes', async () => {
      await expect(svc.changeMember(db, as('adam', 'admin'), users.olive!, 'admin')).rejects.toThrow(/Only an owner/);
      await expect(svc.changeMember(db, as('olive', 'owner'), users.olive!, 'admin')).rejects.toThrow(/own role/);
      await expect(svc.changeMember(db, as('olive', 'owner'), users.olive!, null)).rejects.toThrow(/at least one owner/);
      await svc.changeMember(db, as('adam', 'admin'), users.vic!, 'analyst');
      expect(await svc.getMembershipRole(db, orgId, users.vic!)).toBe('analyst');
    });

    it('lets any member leave and an owner hand over ownership', async () => {
      await svc.changeMember(db, as('newbie', 'editor'), users.newbie!, null);
      expect(await svc.getMembershipRole(db, orgId, users.newbie!)).toBeNull();
      await svc.changeMember(db, as('olive', 'owner'), users.adam!, 'owner');
      await svc.changeMember(db, as('olive', 'owner'), users.olive!, null);
      expect(await svc.getMembershipRole(db, orgId, users.olive!)).toBeNull();
    });
  });

  describe('keys and audit', () => {
    it('creates keys per environment and audits key actions', async () => {
      const { id, publicToken } = await svc.createKey(db, as('adam', 'owner'), { label: 'Site', environment: 'development', allowedOrigins: ['https://dev.example'], monthlyMessageCap: null });
      expect(publicToken).toMatch(/^pk_/);
      const list = await svc.listKeys(db, as('vic', 'analyst'));
      expect(list.map((k) => [k.key.label, k.environment])).toEqual([['Site', 'development']]);
      await expect(svc.revokeKey(db, as('eddie', 'editor'), id)).rejects.toBeInstanceOf(ForbiddenError);
      await svc.revokeKey(db, as('adam', 'owner'), id);
      await expect(svc.revokeKey(db, as('adam', 'owner'), id)).rejects.toMatchObject({ status: 404 });
    });

    it('hides the audit log from editors and viewers', async () => {
      await expect(svc.listAudit(db, as('eddie', 'editor'))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.listAudit(db, as('vic', 'viewer'))).rejects.toBeInstanceOf(ForbiddenError);
      expect((await svc.listAudit(db, as('ana', 'analyst'), { limit: 1 })).length).toBe(1);
    });

    it('wrote one audit row per change, in order', async () => {
      expect(await auditActions()).toEqual([
        'organization.created',
        'organization.renamed',
        'webhook_secret.revealed',
        'webhook_secret.revealed',
        'webhook_secret.rotated',
        'webhook_secret.revealed',
        'webhook_secret.revealed',
        'credential.created',
        'credential.model_changed',
        'credential.model_changed',
        'assistant.draft_saved',
        'tool.created',
        'release.publish',
        'assistant.draft_saved',
        'release.publish',
        'release.promote',
        'release.rollback',
        'credential.model_changed',
        'credential.model_changed',
        'invite.created',
        'invite.accepted',
        'invite.created',
        'invite.revoked',
        'invite.created',
        'invite.created',
        'invite.revoked',
        'member.role_changed',
        'member.left',
        'member.role_changed',
        'member.left',
        'key.created',
        'key.revoked',
      ]);
    });

    it('records the version number on every release audit row', async () => {
      const rows = await db
        .select({ action: schema.auditEvents.action, metadata: schema.auditEvents.metadata })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.organizationId, orgId))
        .orderBy(schema.auditEvents.id);
      const releases = rows.filter((r) => r.action.startsWith('release.'));
      expect(releases.map((r) => [r.action, (r.metadata as { version?: number }).version])).toEqual([
        ['release.publish', 1],
        ['release.publish', 2],
        ['release.promote', 2],
        ['release.rollback', 1],
      ]);
    });
  });

  describe('M3b: identity keys and limits', () => {
    it('creates identity keys sealed to their kid, at most two active per environment', async () => {
      await expect(svc.createIdentityKey(db, keys, as('eddie', 'editor'), 'production')).rejects.toBeInstanceOf(ForbiddenError);
      const a = await svc.createIdentityKey(db, keys, as('adam', 'admin'), 'production');
      const b = await svc.createIdentityKey(db, keys, as('adam', 'admin'), 'production');
      await expect(svc.createIdentityKey(db, keys, as('adam', 'admin'), 'production')).rejects.toMatchObject({ status: 409 });
      // The other environment has its own allowance.
      await svc.createIdentityKey(db, keys, as('adam', 'admin'), 'development');

      const [row] = await db.select().from(schema.identitySigningKeys).where(eq(schema.identitySigningKeys.id, a.id));
      expect(row!.encryptedSecret).not.toContain(a.secret);
      expect(await decryptSecret(keys, { ciphertext: row!.encryptedSecret, wrappedKey: row!.wrappedKey, keyProvider: row!.keyProvider, keyId: row!.keyId }, identityKeyAad(orgId, a.kid))).toBe(a.secret);

      const listed = await svc.listIdentityKeys(db, as('vic', 'viewer'));
      expect(listed).toHaveLength(3);
      expect(JSON.stringify(listed)).not.toContain(a.secret);

      // Revoking frees a slot, so rotation is create-new then revoke-old.
      await expect(svc.revokeIdentityKey(db, as('eddie', 'editor'), b.id)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await svc.revokeIdentityKey(db, as('adam', 'admin'), b.id)).toEqual({ environmentId: a.environmentId });
      await expect(svc.revokeIdentityKey(db, as('adam', 'admin'), b.id)).rejects.toMatchObject({ status: 404 });
      await svc.createIdentityKey(db, keys, as('adam', 'admin'), 'production');

      const audit = await db.select({ action: schema.auditEvents.action, metadata: schema.auditEvents.metadata }).from(schema.auditEvents).where(eq(schema.auditEvents.targetType, 'identity_key'));
      expect(audit.map((r) => r.action)).toEqual(['identity_key.created', 'identity_key.created', 'identity_key.created', 'identity_key.revoked', 'identity_key.created']);
      expect(JSON.stringify(audit)).not.toContain(a.secret);
    });

    it('creates keys with limit overrides and edits them', async () => {
      const { id } = await svc.createKey(db, as('adam', 'admin'), { label: 'Limited', environment: 'production', allowedOrigins: [], monthlyMessageCap: null, messagesPerSession: 30 });
      let [row] = await db.select().from(schema.publishableKeys).where(eq(schema.publishableKeys.id, id));
      expect(row).toMatchObject({ allowedOrigins: [], messagesPerSession: 30, sessionsPerMinute: null });
      await expect(svc.updateKeyLimits(db, as('eddie', 'editor'), id, { sessionsPerMinute: 5, messagesPerMinute: null, messagesPerSession: null, monthlyMessageCap: null })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.updateKeyLimits(db, as('adam', 'admin'), id, { sessionsPerMinute: 0, messagesPerMinute: null, messagesPerSession: null, monthlyMessageCap: null })).rejects.toMatchObject({ status: 400 });
      await svc.updateKeyLimits(db, as('adam', 'admin'), id, { sessionsPerMinute: 5, messagesPerMinute: 50, messagesPerSession: null, monthlyMessageCap: 1000 });
      [row] = await db.select().from(schema.publishableKeys).where(eq(schema.publishableKeys.id, id));
      expect(row).toMatchObject({ sessionsPerMinute: 5, messagesPerMinute: 50, messagesPerSession: null, monthlyMessageCap: 1000 });
      await expect(svc.updateKeyLimits(db, as('adam', 'admin'), crypto.randomUUID(), { sessionsPerMinute: 5, messagesPerMinute: null, messagesPerSession: null, monthlyMessageCap: null })).rejects.toMatchObject({ status: 404 });
    });

    it('saves organization limits for owners and admins, and clears them back to defaults', async () => {
      const none = { messagesPerMinute: null, concurrentRuns: null, monthlyMessageCap: null, dailyTokenBudget: null };
      expect(await svc.getOrganizationLimits(db, as('vic', 'viewer'))).toEqual(none);
      await expect(svc.setOrganizationLimits(db, as('eddie', 'editor'), { ...none, concurrentRuns: 3 })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.setOrganizationLimits(db, as('adam', 'admin'), { ...none, concurrentRuns: -1 })).rejects.toMatchObject({ status: 400 });
      await svc.setOrganizationLimits(db, as('adam', 'admin'), { ...none, concurrentRuns: 3, monthlyMessageCap: 9000 });
      await svc.setOrganizationLimits(db, as('olive', 'owner'), { ...none, concurrentRuns: 4, monthlyMessageCap: 9000 });
      expect(await svc.getOrganizationLimits(db, as('vic', 'viewer'))).toEqual({ ...none, concurrentRuns: 4, monthlyMessageCap: 9000 });
      await svc.setOrganizationLimits(db, as('olive', 'owner'), none);
      expect(await db.select().from(schema.organizationLimits).where(eq(schema.organizationLimits.organizationId, orgId))).toEqual([]);
      const audit = await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).where(eq(schema.auditEvents.action, 'limits.updated'));
      expect(audit).toHaveLength(3);
    });
  });
});
