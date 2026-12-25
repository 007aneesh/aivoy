import { and, eq, isNull } from 'drizzle-orm';
import type { KeyProvider } from '@aivoy/secrets';
import { schema, type Db } from '@aivoy/db';
import { activeSnapshot, openCredential } from '@/lib/services';
import type { ChatContext, ServerTool } from './types';

export class ChatAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = 'ChatAuthError';
    this.status = status;
  }
}

/**
 * Validates a publishable key and Origin, then loads what the key's
 * environment has published: the active assistant version, its credential
 * (decrypted) and its tools. Draft edits are never visible here until
 * someone publishes; a rollback is visible on the next request.
 *
 * Throws ChatAuthError, which the routes turn into 401/403/409 JSON.
 */
export async function loadChatContext(
  db: Db,
  keys: KeyProvider,
  bearer: string | null,
  origin: string | null,
  opts: { decrypt?: boolean } = {},
): Promise<ChatContext> {
  const token = parseBearer(bearer);
  if (!token) throw new ChatAuthError('Missing or malformed Authorization header');

  // 1. Key, not revoked, with its organization.
  const [row] = await db
    .select({ key: schema.publishableKeys, organization: schema.organizations, environment: schema.environments })
    .from(schema.publishableKeys)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.publishableKeys.organizationId))
    .innerJoin(schema.environments, eq(schema.environments.id, schema.publishableKeys.environmentId))
    .where(and(eq(schema.publishableKeys.publicToken, token), isNull(schema.publishableKeys.revokedAt)))
    .limit(1);
  if (!row) throw new ChatAuthError('Invalid or revoked token', 401);
  const { key, organization, environment } = row;

  // 2. Origin allowlist. An empty list allows any origin (server-to-server).
  if (key.allowedOrigins.length > 0) {
    if (!origin || !key.allowedOrigins.includes(origin)) {
      throw new ChatAuthError(`Origin "${origin ?? '<missing>'}" is not allowed for this token`, 403);
    }
  }

  // 3. What this environment serves.
  const release = await activeSnapshot(db, environment.id);
  if (!release) {
    throw new ChatAuthError(`Nothing is published to ${environment.name} yet. Publish the assistant in the console.`, 409);
  }
  const { snapshot } = release;
  if (!snapshot.model) {
    throw new ChatAuthError('The published assistant has no provider configured. Add one and publish again.', 409);
  }

  // 4. Credential the version references. The model and base URL come from the
  //    snapshot, so a version keeps the settings it was published with.
  let credential: ChatContext['credential'];
  let apiKey = '';
  if (opts.decrypt === false) {
    const [cred] = await db
      .select()
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.id, snapshot.model.credentialId), eq(schema.providerCredentials.organizationId, organization.id)))
      .limit(1);
    if (!cred) throw new ChatAuthError('The published version uses a provider credential that no longer exists. Publish again.', 409);
    credential = cred;
  } else {
    const opened = await openCredential(db, keys, organization.id, snapshot.model.credentialId);
    if (!opened) throw new ChatAuthError('The published version uses a provider credential that no longer exists. Publish again.', 409);
    credential = opened.credential;
    apiKey = opened.apiKey;
  }
  credential = { ...credential, provider: snapshot.model.provider, model: snapshot.model.model, baseUrl: snapshot.model.baseUrl };

  const tools: ServerTool[] = snapshot.tools.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    webhookUrl: t.webhookUrl,
    renderAs: t.renderAs,
  }));

  return {
    key,
    organization,
    environment: { id: environment.id, slug: environment.slug },
    release: { versionId: release.versionId, version: release.version },
    snapshot,
    credential,
    apiKey,
    tools,
  };
}

function parseBearer(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1] ?? null;
}
