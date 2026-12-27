/** A new person's first organization. Needs TEST_DATABASE_URL; skipped when unset. */
import type { Database } from '@aivoy/db';
import { LocalKeyProvider } from '@aivoy/secrets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensurePersonalOrganization } from '@/lib/auth/personal-organization';
import * as svc from '@/lib/services';
import { freshDatabase, TEST_DATABASE_URL } from './helpers/testDb';

const keys = new LocalKeyProvider({ masterKey: Buffer.alloc(32, 9).toString('base64') });

describe.skipIf(!TEST_DATABASE_URL)('ensurePersonalOrganization', () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase('personal');
  });
  afterAll(async () => {
    await database?.close();
  });

  it('creates exactly one personal organization under concurrent first requests', async () => {
    const { db } = database;
    const user = await svc.upsertUser(db, { provider: 'dev', subject: 'newcomer', email: 'new@example.com', name: 'Nia' });
    await Promise.all([1, 2, 3].map(() => ensurePersonalOrganization(db, keys, { id: user.id, label: 'new@example.com', name: 'Nia' })));
    const orgs = await svc.listOrganizationsForUser(db, user.id);
    expect(orgs).toEqual([expect.objectContaining({ name: "Nia's workspace", role: 'owner' })]);
  });
});
