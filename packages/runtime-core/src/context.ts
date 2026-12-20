import { parseSnapshot, type AssistantSnapshot } from '@aivoy/core';
import { schema, type Db, type Environment, type Organization, type PublishableKey } from '@aivoy/db';
import type { ModelRef, ToolSpec } from '@aivoy/llm';
import type { ErrorCode } from '@aivoy/protocol';
import { credentialAad, decryptSecret, type KeyProvider } from '@aivoy/secrets';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * A failure the HTTP layer turns into `{ error: { code, message } }` with
 * `status`. `message` is safe to show to the widget's operator: it never
 * contains provider or internal error text.
 */
export class RuntimeError extends Error {
  override readonly name = 'RuntimeError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A tool the published version offers, in the shape the agent and executor use. */
export interface ServerTool extends ToolSpec {
  id: string;
  webhookUrl: string;
  renderAs: string | null;
}

export interface KeyContext {
  key: PublishableKey;
  organization: Organization;
  environment: Pick<Environment, 'id' | 'slug' | 'name'>;
}

export interface ChatContext extends KeyContext {
  release: { versionId: string; version: number };
  snapshot: AssistantSnapshot;
  /** The model the published version uses. `apiKey` is empty when loaded with `decrypt: false`. */
  model: ModelRef;
  tools: ServerTool[];
}

export function parseBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1] ?? null;
}

/** Resolves a publishable key and checks the Origin against its allowlist. */
export async function resolveKey(db: Db, token: string | null, origin: string | null): Promise<KeyContext> {
  if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
  const [row] = await db
    .select({ key: schema.publishableKeys, organization: schema.organizations, environment: schema.environments })
    .from(schema.publishableKeys)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.publishableKeys.organizationId))
    .innerJoin(schema.environments, eq(schema.environments.id, schema.publishableKeys.environmentId))
    .where(and(eq(schema.publishableKeys.publicToken, token), isNull(schema.publishableKeys.revokedAt)))
    .limit(1);
  if (!row) throw new RuntimeError('invalid_session', 'Invalid or revoked token', 401);
  // An empty list allows any origin (server-to-server). M3b changes this.
  if (row.key.allowedOrigins.length > 0 && (!origin || !row.key.allowedOrigins.includes(origin))) {
    throw new RuntimeError('origin_not_allowed', `Origin "${origin ?? '<missing>'}" is not allowed for this token`, 403);
  }
  return { key: row.key, organization: row.organization, environment: row.environment };
}

/**
 * Loads the key a session token names. Checked on every request, so revoking
 * a key ends its sessions at once rather than when their tokens expire.
 */
export async function resolveKeyById(db: Db, keyId: string, organizationId: string): Promise<KeyContext> {
  const [row] = await db
    .select({ key: schema.publishableKeys, organization: schema.organizations, environment: schema.environments })
    .from(schema.publishableKeys)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.publishableKeys.organizationId))
    .innerJoin(schema.environments, eq(schema.environments.id, schema.publishableKeys.environmentId))
    .where(and(eq(schema.publishableKeys.id, keyId), eq(schema.publishableKeys.organizationId, organizationId), isNull(schema.publishableKeys.revokedAt)))
    .limit(1);
  if (!row) throw new RuntimeError('invalid_session', 'Session expired or key revoked. Start a new session.', 401);
  return { key: row.key, organization: row.organization, environment: row.environment };
}

/** The version an environment runs, or null when nothing is published. */
export async function activeSnapshot(db: Db, environmentId: string): Promise<{ versionId: string; version: number; snapshot: AssistantSnapshot } | null> {
  const [row] = await db
    .select({ versionId: schema.assistantVersions.id, version: schema.assistantVersions.version, snapshot: schema.assistantVersions.snapshot })
    .from(schema.environments)
    .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
    .where(eq(schema.environments.id, environmentId))
    .limit(1);
  if (!row) return null;
  return { versionId: row.versionId, version: row.version, snapshot: parseSnapshot(row.snapshot) };
}

/** Loads a credential of `organizationId` and decrypts its API key. Null when it does not exist. */
export async function openCredential(db: Db, keys: KeyProvider, organizationId: string, credentialId: string) {
  const [row] = await db
    .select()
    .from(schema.providerCredentials)
    .where(and(eq(schema.providerCredentials.id, credentialId), eq(schema.providerCredentials.organizationId, organizationId)))
    .limit(1);
  if (!row) return null;
  const apiKey = await decryptSecret(
    keys,
    { ciphertext: row.encryptedKey, wrappedKey: row.wrappedKey, keyProvider: row.keyProvider, keyId: row.keyId },
    credentialAad(organizationId),
  );
  return { credential: row, apiKey };
}

/**
 * Everything one chat request needs, read from what the key's environment
 * has published. Draft edits are never visible; a rollback is visible on the
 * next request.
 */
export async function loadChatContext(
  db: Db,
  keys: KeyProvider,
  key: KeyContext,
  opts: { decrypt?: boolean } = {},
): Promise<ChatContext> {
  const release = await activeSnapshot(db, key.environment.id);
  if (!release) {
    throw new RuntimeError('nothing_published', `Nothing is published to ${key.environment.name} yet. Publish the assistant in the console.`, 409);
  }
  const { snapshot } = release;
  if (!snapshot.model) {
    throw new RuntimeError('assistant_misconfigured', 'The published assistant has no provider configured. Add one and publish again.', 409);
  }

  let apiKey = '';
  if (opts.decrypt === false) {
    const [cred] = await db
      .select({ id: schema.providerCredentials.id })
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.id, snapshot.model.credentialId), eq(schema.providerCredentials.organizationId, key.organization.id)))
      .limit(1);
    if (!cred) throw missingCredential();
  } else {
    const opened = await openCredential(db, keys, key.organization.id, snapshot.model.credentialId);
    if (!opened) throw missingCredential();
    apiKey = opened.apiKey;
  }

  return {
    ...key,
    release: { versionId: release.versionId, version: release.version },
    snapshot,
    // Provider, model and base URL come from the snapshot, so a version keeps the settings it was published with.
    model: { provider: snapshot.model.provider, model: snapshot.model.model, baseUrl: snapshot.model.baseUrl, credentialId: snapshot.model.credentialId, apiKey },
    tools: snapshot.tools.map((t) => ({ id: t.id, name: t.name, description: t.description, parameters: t.inputSchema, webhookUrl: t.webhookUrl, renderAs: t.renderAs })),
  };
}

function missingCredential() {
  return new RuntimeError('assistant_misconfigured', 'The published version uses a provider credential that no longer exists. Publish again.', 409);
}
