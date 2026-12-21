import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { generateIdentityKey, type KeyProvider } from '@aivoy/secrets';
import { recordAudit } from './audit';
import type { EnvironmentSlug } from './organizations';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

/** Two active keys per environment: the current one and the next, so rotation has no gap. */
export const MAX_ACTIVE_IDENTITY_KEYS = 2;

/**
 * Creates an identity signing key for an environment (M3b). The customer's
 * backend signs identity JWTs with the secret, which is returned once and
 * stored only sealed to the organization and `kid`.
 */
export async function createIdentityKey(
  db: Db,
  keys: KeyProvider,
  actor: ServiceActor,
  environment: EnvironmentSlug,
): Promise<{ id: string; kid: string; secret: string; environmentId: string }> {
  can(actor, 'keys.manage');
  const generated = await generateIdentityKey(keys, actor.organizationId);
  return db.transaction(async (tx) => {
    // Lock the environment so two creates cannot both pass the count check.
    const [env] = await tx
      .select({ id: schema.environments.id })
      .from(schema.environments)
      .where(and(eq(schema.environments.organizationId, actor.organizationId), eq(schema.environments.slug, environment)))
      .for('update');
    if (!env) throw new ServiceError(`Environment ${environment} not found.`, 404);
    const [active] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.identitySigningKeys)
      .where(and(eq(schema.identitySigningKeys.environmentId, env.id), isNull(schema.identitySigningKeys.revokedAt)));
    if (active!.n >= MAX_ACTIVE_IDENTITY_KEYS) {
      throw new ServiceError(`This environment already has ${MAX_ACTIVE_IDENTITY_KEYS} active identity keys. Revoke one first.`, 409);
    }
    const { sealed } = generated;
    const [row] = await tx
      .insert(schema.identitySigningKeys)
      .values({
        organizationId: actor.organizationId,
        environmentId: env.id,
        kid: generated.kid,
        encryptedSecret: sealed.ciphertext,
        wrappedKey: sealed.wrappedKey!,
        keyProvider: sealed.keyProvider!,
        keyId: sealed.keyId!,
        createdBy: actor.userId,
      })
      .returning({ id: schema.identitySigningKeys.id });
    await recordAudit(tx, actor, { action: 'identity_key.created', targetType: 'identity_key', targetId: row!.id, metadata: { kid: generated.kid, environment } });
    return { id: row!.id, kid: generated.kid, secret: generated.secret, environmentId: env.id };
  });
}

export async function listIdentityKeys(db: DbOrTx, actor: ServiceActor) {
  can(actor, 'config.read');
  return db
    .select({
      id: schema.identitySigningKeys.id,
      kid: schema.identitySigningKeys.kid,
      environment: schema.environments.slug,
      createdAt: schema.identitySigningKeys.createdAt,
      lastUsedAt: schema.identitySigningKeys.lastUsedAt,
      revokedAt: schema.identitySigningKeys.revokedAt,
    })
    .from(schema.identitySigningKeys)
    .innerJoin(schema.environments, eq(schema.environments.id, schema.identitySigningKeys.environmentId))
    .where(eq(schema.identitySigningKeys.organizationId, actor.organizationId))
    .orderBy(desc(schema.identitySigningKeys.createdAt));
}

/** Returns the environment id, for cache invalidation. */
export async function revokeIdentityKey(db: Db, actor: ServiceActor, id: string): Promise<{ environmentId: string }> {
  can(actor, 'keys.manage');
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.identitySigningKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.identitySigningKeys.id, id), eq(schema.identitySigningKeys.organizationId, actor.organizationId), isNull(schema.identitySigningKeys.revokedAt)))
      .returning({ kid: schema.identitySigningKeys.kid, environmentId: schema.identitySigningKeys.environmentId });
    if (!rows.length) throw new ServiceError('Identity key not found or already revoked.', 404);
    await recordAudit(tx, actor, { action: 'identity_key.revoked', targetType: 'identity_key', targetId: id, metadata: { kid: rows[0]!.kid } });
    return { environmentId: rows[0]!.environmentId };
  });
}
