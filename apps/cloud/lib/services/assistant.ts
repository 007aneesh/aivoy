import { BlockedAddressError, checkUrl } from '@aivoy/net';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { buildSnapshot, SEARCH_TOOL_NAME, type AssistantSnapshot, type KnowledgeSettings } from '@aivoy/core';
import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { recordAudit } from './audit';
import { lockCollections } from './knowledge';
import { can, ServiceError, type DbOrTx, type ServiceActor } from './types';

export interface DraftFields {
  name: string;
  greeting: string | null;
  systemPrompt: string | null;
  suggestedPrompts: string[];
  providerCredentialId: string | null;
  avatarUrl: string | null;
  theme: Record<string, unknown>;
  /** Collections to search. Null for none; left as it is when absent. */
  knowledge?: KnowledgeSettings | null;
}

export async function getDraft(db: DbOrTx, organizationId: string) {
  const [row] = await db.select().from(schema.assistants).where(eq(schema.assistants.organizationId, organizationId)).limit(1);
  return row ?? null;
}

/** Saves the draft. Live chat does not change until someone publishes. */
export async function saveDraft(db: Db, actor: ServiceActor, fields: DraftFields): Promise<void> {
  can(actor, 'assistant.edit');
  await db.transaction(async (tx) => {
    if (fields.providerCredentialId) {
      const [cred] = await tx
        .select({ id: schema.providerCredentials.id })
        .from(schema.providerCredentials)
        .where(and(eq(schema.providerCredentials.id, fields.providerCredentialId), eq(schema.providerCredentials.organizationId, actor.organizationId)))
        .limit(1);
      if (!cred) throw new ServiceError('Provider credential not found.', 404);
    }
    if (fields.knowledge && !(await lockCollections(tx, actor.organizationId, fields.knowledge.collectionIds))) throw new ServiceError('Collection not found.', 404);
    const row = { organizationId: actor.organizationId, ...fields, updatedAt: new Date(), updatedBy: actor.userId };
    await tx.insert(schema.assistants).values(row).onConflictDoUpdate({ target: schema.assistants.organizationId, set: row });
    await recordAudit(tx, actor, { action: 'assistant.draft_saved', targetType: 'assistant', metadata: { name: fields.name } });
  });
}

/**
 * The credential the draft would use: its own choice if it still belongs to
 * the organization, else the newest credential. Same rule v1 chat used.
 */
async function resolveDraftCredential(db: DbOrTx, organizationId: string, preferredId: string | null) {
  const rows = await db
    .select({ id: schema.providerCredentials.id, provider: schema.providerCredentials.provider, model: schema.providerCredentials.model, baseUrl: schema.providerCredentials.baseUrl })
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.organizationId, organizationId))
    .orderBy(
      preferredId ? desc(sql`${schema.providerCredentials.id} = ${preferredId}`) : asc(sql`1`),
      desc(schema.providerCredentials.createdAt),
    )
    .limit(1);
  return rows[0] ?? null;
}

/** Builds the snapshot the draft would publish as, without writing anything. */
export async function draftSnapshot(db: DbOrTx, organizationId: string): Promise<{ assistantId: string | null; snapshot: AssistantSnapshot }> {
  const draft = await getDraft(db, organizationId);
  const [credential, tools] = await Promise.all([
    resolveDraftCredential(db, organizationId, draft?.providerCredentialId ?? null),
    db.select().from(schema.tools).where(eq(schema.tools.organizationId, organizationId)),
  ]);
  return {
    assistantId: draft?.id ?? null,
    snapshot: buildSnapshot({
      assistant: draft
        ? {
            name: draft.name,
            avatarUrl: draft.avatarUrl,
            greeting: draft.greeting,
            suggestedPrompts: draft.suggestedPrompts,
            systemPrompt: draft.systemPrompt,
            theme: draft.theme,
            enabledClientTools: draft.enabledClientTools,
          }
        : null,
      credential,
      tools: tools.map((t) => ({ id: t.id, name: t.name, description: t.description, inputSchema: t.inputSchema, webhookUrl: t.webhookUrl, renderAs: t.renderAs, enabled: t.enabled })),
      knowledge: draft?.knowledge,
    }),
  };
}

// ---- Tools (part of the draft) -------------------------------------------------

export interface ToolFields {
  name: string;
  description: string;
  webhookUrl: string;
  inputSchema: Record<string, unknown>;
  renderAs: string | null;
  enabled: boolean;
}

export async function listTools(db: DbOrTx, organizationId: string) {
  return db.select().from(schema.tools).where(eq(schema.tools.organizationId, organizationId)).orderBy(asc(schema.tools.name));
}

function assertToolName(name: string) {
  if (name === SEARCH_TOOL_NAME) throw new ServiceError(`${SEARCH_TOOL_NAME} is the name of aivoy's own knowledge search. Choose another name.`, 409);
}

/** Tells the person saving a tool what the runtime would only log. The runtime checks again on every call. */
function assertWebhookUrl(fields: ToolFields, opts: { allowPrivate?: boolean }) {
  // A tool saved before this check can still be turned off.
  if (!fields.enabled) return;
  try {
    checkUrl(fields.webhookUrl, opts.allowPrivate, true);
  } catch (e) {
    if (e instanceof BlockedAddressError) throw new ServiceError(`${e.message} Whoever runs this aivoy can allow it with AIVOY_WEBHOOK_ALLOW_PRIVATE.`);
    throw e;
  }
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code?: string }).code === '23505';
}

export async function createTool(db: Db, actor: ServiceActor, fields: ToolFields, opts: { allowPrivate?: boolean } = {}): Promise<string> {
  can(actor, 'assistant.edit');
  assertToolName(fields.name);
  assertWebhookUrl(fields, opts);
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.insert(schema.tools).values({ organizationId: actor.organizationId, ...fields }).returning({ id: schema.tools.id });
      await recordAudit(tx, actor, { action: 'tool.created', targetType: 'tool', targetId: row!.id, metadata: { name: fields.name, webhookUrl: fields.webhookUrl } });
      return row!.id;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ServiceError(`A tool named ${fields.name} already exists.`, 409);
    throw e;
  }
}

export async function updateTool(db: Db, actor: ServiceActor, id: string, fields: ToolFields, opts: { allowPrivate?: boolean } = {}): Promise<void> {
  can(actor, 'assistant.edit');
  assertToolName(fields.name);
  assertWebhookUrl(fields, opts);
  try {
    await db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.tools)
        .set(fields)
        .where(and(eq(schema.tools.id, id), eq(schema.tools.organizationId, actor.organizationId)))
        .returning({ id: schema.tools.id });
      if (!rows.length) throw new ServiceError('Tool not found.', 404);
      await recordAudit(tx, actor, { action: 'tool.updated', targetType: 'tool', targetId: id, metadata: { name: fields.name, enabled: fields.enabled } });
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ServiceError(`A tool named ${fields.name} already exists.`, 409);
    throw e;
  }
}

/** Deleting a tool changes the draft only. Published versions keep their copy of it. */
export async function deleteTool(db: Db, actor: ServiceActor, id: string): Promise<void> {
  can(actor, 'assistant.edit');
  await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.tools)
      .where(and(eq(schema.tools.id, id), eq(schema.tools.organizationId, actor.organizationId)))
      .returning({ name: schema.tools.name });
    if (!rows.length) throw new ServiceError('Tool not found.', 404);
    await recordAudit(tx, actor, { action: 'tool.deleted', targetType: 'tool', targetId: id, metadata: { name: rows[0]!.name } });
  });
}
