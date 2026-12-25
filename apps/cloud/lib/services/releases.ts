import { and, desc, eq, sql } from 'drizzle-orm';
import { diffSnapshots, parseSnapshot, releaseActionFor, SNAPSHOT_SCHEMA_VERSION, snapshotsEqual, type AssistantSnapshot, type SnapshotChange } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { draftSnapshot } from './assistant';
import { recordAudit } from './audit';
import type { EnvironmentSlug } from './organizations';
import { can, ServiceError, type DbOrTx, type ServiceActor, type Tx } from './types';

async function lockEnvironment(tx: Tx, organizationId: string, slug: EnvironmentSlug) {
  const [env] = await tx
    .select()
    .from(schema.environments)
    .where(and(eq(schema.environments.organizationId, organizationId), eq(schema.environments.slug, slug)))
    .for('update');
  if (!env) throw new ServiceError(`Environment ${slug} not found.`, 404);
  return env;
}

/** Refuses a version whose credential was deleted: chat could not answer with it. Returns the version number. */
async function assertRunnable(tx: Tx, organizationId: string, versionId: string, label: string): Promise<number> {
  const [row] = await tx
    .select({ snapshot: schema.assistantVersions.snapshot, version: schema.assistantVersions.version })
    .from(schema.assistantVersions).where(eq(schema.assistantVersions.id, versionId)).limit(1);
  const model = row ? parseSnapshot(row.snapshot).model : null;
  if (!model) throw new ServiceError(`${label} has no provider credential. Publish a new version instead.`, 409);
  const [cred] = await tx
    .select({ id: schema.providerCredentials.id })
    .from(schema.providerCredentials)
    .where(and(eq(schema.providerCredentials.id, model.credentialId), eq(schema.providerCredentials.organizationId, organizationId)))
    .limit(1);
  if (!cred) throw new ServiceError(`${label} uses a provider credential that was deleted. Publish a new version instead.`, 409);
  return row!.version;
}

async function pointEnvironment(
  tx: Tx,
  actor: ServiceActor,
  env: typeof schema.environments.$inferSelect,
  versionId: string,
  action: 'publish' | 'promote' | 'rollback',
  metadata: Record<string, unknown>,
) {
  await tx.update(schema.environments).set({ activeVersionId: versionId }).where(eq(schema.environments.id, env.id));
  await tx.insert(schema.releases).values({
    organizationId: actor.organizationId,
    environmentId: env.id,
    versionId,
    previousVersionId: env.activeVersionId,
    action,
    actorUserId: actor.userId,
  });
  await recordAudit(tx, actor, {
    action: `release.${action}`,
    targetType: 'environment',
    targetId: env.slug,
    metadata: { versionId, previousVersionId: env.activeVersionId, ...metadata },
  });
}

/**
 * Publishes the current draft to `environment`: stores it as the next
 * immutable version and points the environment at it. If the draft equals
 * the latest version, that version is reused instead of making a duplicate.
 */
export async function publish(db: Db, actor: ServiceActor, environment: EnvironmentSlug, note?: string): Promise<{ versionId: string; version: number }> {
  can(actor, releaseActionFor(environment));
  return db.transaction(async (tx) => {
    // Serialize publishes per organization on the draft row.
    const [draft] = await tx.select({ id: schema.assistants.id }).from(schema.assistants).where(eq(schema.assistants.organizationId, actor.organizationId)).for('update');
    if (!draft) throw new ServiceError('Save the assistant before publishing.', 409);
    const { snapshot } = await draftSnapshot(tx, actor.organizationId);
    if (!snapshot.model) throw new ServiceError('Add a provider credential before publishing.', 409);

    const [latest] = await tx
      .select()
      .from(schema.assistantVersions)
      .where(eq(schema.assistantVersions.assistantId, draft.id))
      .orderBy(desc(schema.assistantVersions.version))
      .limit(1);

    let versionId: string;
    let version: number;
    let changes: SnapshotChange[];
    if (latest && snapshotsEqual(parseSnapshot(latest.snapshot), snapshot)) {
      versionId = latest.id;
      version = latest.version;
      changes = [];
    } else {
      version = (latest?.version ?? 0) + 1;
      changes = diffSnapshots(latest ? parseSnapshot(latest.snapshot) : null, snapshot);
      const [row] = await tx
        .insert(schema.assistantVersions)
        .values({
          organizationId: actor.organizationId,
          assistantId: draft.id,
          version,
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          snapshot,
          note: note?.trim() || null,
          createdBy: actor.userId,
        })
        .returning({ id: schema.assistantVersions.id });
      versionId = row!.id;
    }

    const env = await lockEnvironment(tx, actor.organizationId, environment);
    if (env.activeVersionId === versionId) throw new ServiceError(`${env.name} already runs version ${version}.`, 409);
    await pointEnvironment(tx, actor, env, versionId, 'publish', { version, changes: changes.map((c) => c.summary) });
    return { versionId, version };
  });
}

/** Points Production at the version Development runs. */
export async function promote(db: Db, actor: ServiceActor): Promise<{ versionId: string }> {
  can(actor, 'release.production');
  return db.transaction(async (tx) => {
    const dev = await lockEnvironment(tx, actor.organizationId, 'development');
    const prod = await lockEnvironment(tx, actor.organizationId, 'production');
    if (!dev.activeVersionId) throw new ServiceError('Development has nothing published yet.', 409);
    if (prod.activeVersionId === dev.activeVersionId) throw new ServiceError('Production already runs the same version as Development.', 409);
    const version = await assertRunnable(tx, actor.organizationId, dev.activeVersionId, 'The Development version');
    await pointEnvironment(tx, actor, prod, dev.activeVersionId, 'promote', { version });
    return { versionId: dev.activeVersionId };
  });
}

/** Points an environment at an earlier version of this organization's assistant. */
export async function rollback(db: Db, actor: ServiceActor, environment: EnvironmentSlug, versionId: string): Promise<void> {
  can(actor, releaseActionFor(environment));
  await db.transaction(async (tx) => {
    const [version] = await tx
      .select({ id: schema.assistantVersions.id, version: schema.assistantVersions.version })
      .from(schema.assistantVersions)
      .where(and(eq(schema.assistantVersions.id, versionId), eq(schema.assistantVersions.organizationId, actor.organizationId)))
      .limit(1);
    if (!version) throw new ServiceError('Version not found.', 404);
    const env = await lockEnvironment(tx, actor.organizationId, environment);
    if (env.activeVersionId === versionId) throw new ServiceError(`${env.name} already runs version ${version.version}.`, 409);
    await assertRunnable(tx, actor.organizationId, versionId, `Version ${version.version}`);
    await pointEnvironment(tx, actor, env, versionId, 'rollback', { version: version.version });
  });
}

export interface VersionView {
  id: string;
  version: number;
  note: string | null;
  createdAt: Date;
  createdBy: string | null;
  createdByEmail: string | null;
  /** Environment slugs running this version. */
  liveIn: string[];
}

export async function listVersions(db: DbOrTx, actor: ServiceActor): Promise<VersionView[]> {
  can(actor, 'config.read');
  const [versions, envs] = await Promise.all([
    db
      .select({
        id: schema.assistantVersions.id,
        version: schema.assistantVersions.version,
        note: schema.assistantVersions.note,
        createdAt: schema.assistantVersions.createdAt,
        createdBy: schema.assistantVersions.createdBy,
        createdByEmail: schema.users.email,
      })
      .from(schema.assistantVersions)
      .leftJoin(schema.users, eq(schema.users.id, schema.assistantVersions.createdBy))
      .where(eq(schema.assistantVersions.organizationId, actor.organizationId))
      .orderBy(desc(schema.assistantVersions.version))
      .limit(100),
    db
      .select({ slug: schema.environments.slug, activeVersionId: schema.environments.activeVersionId })
      .from(schema.environments)
      .where(eq(schema.environments.organizationId, actor.organizationId)),
  ]);
  return versions.map((v) => ({ ...v, liveIn: envs.filter((e) => e.activeVersionId === v.id).map((e) => e.slug) }));
}

export interface ReleaseView {
  id: string;
  environment: string;
  version: number;
  previousVersion: number | null;
  action: 'publish' | 'promote' | 'rollback';
  actorEmail: string | null;
  createdAt: Date;
}

export async function listReleases(db: DbOrTx, actor: ServiceActor, limit = 50): Promise<ReleaseView[]> {
  can(actor, 'config.read');
  const prev = sql<number | null>`(select v2.version from assistant_versions v2 where v2.id = ${schema.releases.previousVersionId})`;
  return db
    .select({
      id: schema.releases.id,
      environment: schema.environments.slug,
      version: schema.assistantVersions.version,
      previousVersion: prev,
      action: schema.releases.action,
      actorEmail: schema.users.email,
      createdAt: schema.releases.createdAt,
    })
    .from(schema.releases)
    .innerJoin(schema.environments, eq(schema.environments.id, schema.releases.environmentId))
    .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.releases.versionId))
    .leftJoin(schema.users, eq(schema.users.id, schema.releases.actorUserId))
    .where(eq(schema.releases.organizationId, actor.organizationId))
    .orderBy(desc(schema.releases.createdAt))
    .limit(limit);
}

export interface EnvironmentStatus {
  slug: string;
  name: string;
  version: number | null;
  versionId: string | null;
  /** True when the draft differs from what this environment runs. */
  unpublishedChanges: boolean;
  changes: SnapshotChange[];
}

/** What each environment runs and how the draft differs from it. */
export async function releaseStatus(db: DbOrTx, actor: ServiceActor): Promise<{ draft: AssistantSnapshot; environments: EnvironmentStatus[] }> {
  can(actor, 'config.read');
  const { snapshot: draft } = await draftSnapshot(db, actor.organizationId);
  const rows = await db
    .select({
      slug: schema.environments.slug,
      name: schema.environments.name,
      versionId: schema.environments.activeVersionId,
      version: schema.assistantVersions.version,
      snapshot: schema.assistantVersions.snapshot,
    })
    .from(schema.environments)
    .leftJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
    .where(eq(schema.environments.organizationId, actor.organizationId))
    .orderBy(schema.environments.slug);
  return {
    draft,
    environments: rows.map((r) => {
      const live = r.snapshot ? parseSnapshot(r.snapshot) : null;
      const changes = live ? diffSnapshots(live, draft) : [{ field: 'all', summary: 'never published' }];
      return { slug: r.slug, name: r.name, version: r.version, versionId: r.versionId, unpublishedChanges: changes.length > 0, changes };
    }),
  };
}

/** The snapshot an environment serves, or null when nothing is published. Used by the chat path. */
export async function activeSnapshot(db: DbOrTx, environmentId: string): Promise<{ versionId: string; version: number; snapshot: AssistantSnapshot } | null> {
  const [row] = await db
    .select({ versionId: schema.assistantVersions.id, version: schema.assistantVersions.version, snapshot: schema.assistantVersions.snapshot })
    .from(schema.environments)
    .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
    .where(eq(schema.environments.id, environmentId))
    .limit(1);
  if (!row) return null;
  return { versionId: row.versionId, version: row.version, snapshot: parseSnapshot(row.snapshot) };
}
