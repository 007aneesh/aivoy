import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { credentialAad, encryptSecret, rewrapAll, rewrapStatus, type KeyProvider, type RewrapReport } from '@aivoy/secrets';
import { recordAudit } from './audit';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

export type ProviderName = (typeof schema.providerEnum.enumValues)[number];

export interface CredentialInput {
  provider: ProviderName;
  label: string;
  apiKey: string;
  model: string;
  baseUrl: string | null;
}

/** Shows enough of a key to recognize it, never enough to use it. */
export function keyHint(apiKey: string): string {
  return apiKey.length <= 8 ? '••••' : `${apiKey.slice(0, 3)}…${apiKey.slice(-4)}`;
}

const aadFor = credentialAad;

export async function createCredential(db: Db, keys: KeyProvider, actor: ServiceActor, input: CredentialInput): Promise<string> {
  can(actor, 'credentials.manage');
  const sealed = await encryptSecret(keys, input.apiKey, aadFor(actor.organizationId));
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.providerCredentials)
      .values({
        organizationId: actor.organizationId,
        provider: input.provider,
        label: input.label,
        model: input.model,
        baseUrl: input.baseUrl,
        encryptedKey: sealed.ciphertext,
        wrappedKey: sealed.wrappedKey,
        keyProvider: sealed.keyProvider,
        keyId: sealed.keyId,
      })
      .returning({ id: schema.providerCredentials.id });
    await recordAudit(tx, actor, {
      action: 'credential.created',
      targetType: 'credential',
      targetId: row!.id,
      metadata: { provider: input.provider, model: input.model, label: input.label, keyHint: keyHint(input.apiKey) },
    });
    return row!.id;
  });
}

export async function listCredentials(db: DbOrTx, actor: ServiceActor) {
  can(actor, 'config.read');
  return db
    .select({
      id: schema.providerCredentials.id,
      provider: schema.providerCredentials.provider,
      label: schema.providerCredentials.label,
      model: schema.providerCredentials.model,
      baseUrl: schema.providerCredentials.baseUrl,
      createdAt: schema.providerCredentials.createdAt,
      legacy: sql<boolean>`${schema.providerCredentials.wrappedKey} is null`,
    })
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.organizationId, actor.organizationId))
    .orderBy(desc(schema.providerCredentials.createdAt));
}

/** The draft uses the new model at once. Published versions keep theirs until someone publishes again. */
export async function changeModel(db: Db, actor: ServiceActor, id: string, model: string): Promise<void> {
  can(actor, 'credentials.manage');
  await db.transaction(async (tx) => {
    const mine = and(eq(schema.providerCredentials.id, id), eq(schema.providerCredentials.organizationId, actor.organizationId));
    const [row] = await tx.select({ label: schema.providerCredentials.label, model: schema.providerCredentials.model }).from(schema.providerCredentials).where(mine).for('update');
    if (!row) throw new ServiceError('Credential not found.', 404);
    if (row.model === model) return;
    await tx.update(schema.providerCredentials).set({ model }).where(mine);
    await recordAudit(tx, actor, { action: 'credential.model_changed', targetType: 'credential', targetId: id, metadata: { label: row.label, from: row.model, to: model } });
  });
}

/** Refused while a live environment's version or a knowledge collection uses the credential. */
export async function deleteCredential(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'credentials.manage');
  await db.transaction(async (tx) => {
    const inUse = await tx
      .select({ name: schema.environments.name, version: schema.assistantVersions.version })
      .from(schema.environments)
      .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
      .where(and(eq(schema.environments.organizationId, actor.organizationId), sql`${schema.assistantVersions.snapshot}->'model'->>'credentialId' = ${id}`));
    if (inUse.length) {
      const where = inUse.map((e) => `${e.name} (version ${e.version})`).join(' and ');
      throw new ServiceError(`${where} uses this credential. Publish a version with another credential first.`, 409);
    }
    const collections = await tx
      .select({ name: schema.kbCollections.name })
      .from(schema.kbCollections)
      .where(and(eq(schema.kbCollections.organizationId, actor.organizationId), eq(schema.kbCollections.embeddingCredentialId, id)));
    if (collections.length) {
      throw new ServiceError(`The knowledge collection ${collections.map((c) => `"${c.name}"`).join(', ')} uses this credential. Delete the collection first.`, 409);
    }
    const rows = await tx
      .delete(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.id, id), eq(schema.providerCredentials.organizationId, actor.organizationId)))
      .returning({ provider: schema.providerCredentials.provider, label: schema.providerCredentials.label });
    if (!rows.length) throw new ServiceError('Credential not found.', 404);
    await recordAudit(tx, actor, { action: 'credential.deleted', targetType: 'credential', targetId: id, metadata: rows[0] });
  });
}

function sealedOf(row: typeof schema.providerCredentials.$inferSelect) {
  return { ciphertext: row.encryptedKey, wrappedKey: row.wrappedKey, keyProvider: row.keyProvider, keyId: row.keyId };
}

/**
 * Brings every credential up to the current master key, converting legacy v1
 * rows to envelopes. Idempotent. Each row is written only if it has not
 * changed since it was read. The CLI's `aivoy secrets rewrap` does the same.
 */
export async function rewrapAllCredentials(db: Db, keys: KeyProvider, opts: { dryRun?: boolean } = {}): Promise<RewrapReport> {
  const rows = await db.select().from(schema.providerCredentials);
  return rewrapAll(
    keys,
    rows.map((r) => ({ id: r.id, organizationId: r.organizationId, sealed: sealedOf(r) })),
    async (row, next) => {
      const updated = await db
        .update(schema.providerCredentials)
        .set({ encryptedKey: next.ciphertext, wrappedKey: next.wrappedKey, keyProvider: next.keyProvider, keyId: next.keyId })
        .where(and(eq(schema.providerCredentials.id, row.id), eq(schema.providerCredentials.encryptedKey, row.sealed.ciphertext)))
        .returning({ id: schema.providerCredentials.id });
      return updated.length > 0;
    },
    opts,
  );
}

/** How many credentials still need `aivoy secrets rewrap`. */
export async function countCredentialsNeedingRewrap(db: DbOrTx, keys: KeyProvider): Promise<{ legacy: number; oldKey: number }> {
  const rows = await db
    .select({ wrappedKey: schema.providerCredentials.wrappedKey, keyProvider: schema.providerCredentials.keyProvider, keyId: schema.providerCredentials.keyId })
    .from(schema.providerCredentials);
  return rewrapStatus(keys, rows);
}
