import type { InvalidationTarget } from '@aivoy/bus';
import { parseSnapshot, type AssistantSnapshot } from '@aivoy/core';
import { schema, type Db, type Environment, type Organization, type OrganizationLimits, type PublishableKey } from '@aivoy/db';
import type { ModelRef, ToolSpec } from '@aivoy/llm';
import type { ErrorCode, PublicConfig } from '@aivoy/protocol';
import { credentialAad, decryptSecret, openWebhookSecret, type KeyProvider } from '@aivoy/secrets';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { TtlCache } from './cache';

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
  /** The organization's limit overrides, or null when it uses the instance defaults. */
  limits: OrganizationLimits | null;
}

/**
 * The identified end user, as the customer's identity JWT described them.
 * Sent to webhooks so tools can act for that user; never sent to the model.
 */
export interface EndUserScope {
  /** The customer's own user id (the JWT `sub`). */
  id: string;
  email: string | null;
  name: string | null;
  attributes: Record<string, unknown>;
}

export interface ChatContext extends KeyContext {
  /** Set for identified v2 sessions. */
  user?: EndUserScope | null;
  release: { versionId: string; version: number };
  snapshot: AssistantSnapshot;
  /** The model the published version uses. `apiKey` is empty when loaded with `decrypt: false`. */
  model: ModelRef;
  tools: ServerTool[];
  /** Signs tool webhooks. Null when there are no tools, or when loaded with `decrypt: false`. */
  webhookSecret: string | null;
}

/** What the widget may know about a published assistant. Holds no instructions, tools or credentials. */
export function publicConfig(ctx: Pick<ChatContext, 'snapshot' | 'environment' | 'release'>): PublicConfig {
  const { persona, ui } = ctx.snapshot;
  return {
    assistant: {
      name: persona.name,
      avatarUrl: persona.avatarUrl,
      greeting: persona.greeting,
      suggestedPrompts: persona.suggestedPrompts,
      theme: ui.theme,
      enabledClientTools: ui.enabledClientTools,
    },
    release: { environment: ctx.environment.slug, version: ctx.release.version },
  };
}

export function parseBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1] ?? null;
}

/**
 * The Origin rule (M3b). A key lists the browser origins it serves. An empty
 * list makes it a server-only key: requests from a browser (which always send
 * `Origin` on cross-origin fetches) are refused, requests without one pass.
 */
export function checkOrigin(key: PublishableKey, origin: string | null) {
  if (key.allowedOrigins.length === 0) {
    if (origin) throw new RuntimeError('origin_not_allowed', 'This key is for server use only. Add the page origin to its allowed origins in the console.', 403);
    return;
  }
  if (!origin || !key.allowedOrigins.includes(origin)) {
    throw new RuntimeError('origin_not_allowed', `Origin "${origin ?? '<missing>'}" is not allowed for this token`, 403);
  }
}

async function loadKey(db: Db, where: SQL | undefined): Promise<KeyContext | null> {
  const [row] = await db
    .select({ key: schema.publishableKeys, organization: schema.organizations, environment: schema.environments, limits: schema.organizationLimits })
    .from(schema.publishableKeys)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.publishableKeys.organizationId))
    .innerJoin(schema.environments, eq(schema.environments.id, schema.publishableKeys.environmentId))
    .leftJoin(schema.organizationLimits, eq(schema.organizationLimits.organizationId, schema.publishableKeys.organizationId))
    .where(and(where, isNull(schema.publishableKeys.revokedAt)))
    .limit(1);
  if (!row) return null;
  return { key: row.key, organization: row.organization, environment: { id: row.environment.id, slug: row.environment.slug, name: row.environment.name }, limits: row.limits };
}

/** Resolves a publishable key and checks the Origin against its allowlist. Uncached; the runtime uses {@link ContextLoader}. */
export async function resolveKey(db: Db, token: string | null, origin: string | null): Promise<KeyContext> {
  if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
  const key = await loadKey(db, eq(schema.publishableKeys.publicToken, token));
  if (!key) throw new RuntimeError('invalid_session', 'Invalid or revoked token', 401);
  checkOrigin(key.key, origin);
  return key;
}

/**
 * Loads the key a session token names. Checked on every request, so revoking
 * a key ends its sessions (at once with invalidation, within the cache TTL
 * without it) rather than when their tokens expire.
 */
export async function resolveKeyById(db: Db, keyId: string, organizationId: string): Promise<KeyContext> {
  const key = await loadKey(db, and(eq(schema.publishableKeys.id, keyId), eq(schema.publishableKeys.organizationId, organizationId)));
  if (!key) throw sessionEnded();
  return key;
}

function sessionEnded() {
  return new RuntimeError('invalid_session', 'Session expired or key revoked. Start a new session.', 401);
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
 * next request. Uncached; the runtime uses {@link ContextLoader}.
 */
export function loadChatContext(db: Db, keys: KeyProvider, key: KeyContext, opts: { decrypt?: boolean } = {}): Promise<ChatContext> {
  return new ContextLoader(db, keys, { cache: false }).chatContext(key, opts);
}

type Release = { versionId: string; version: number; snapshot: AssistantSnapshot };

/**
 * Key and chat context resolution for the runtime, with the M3b caches
 * (docs/architecture/m3-plan.md): keys and active releases for 30 s,
 * snapshots by version id without expiry (versions never change), decrypted
 * credentials for 5 minutes. The console's invalidations clear entries at
 * once on every instance; the TTLs bound a missed invalidation.
 */
export class ContextLoader {
  private readonly keysByToken: TtlCache<string, KeyContext>;
  private readonly keysById: TtlCache<string, KeyContext>;
  private readonly releases: TtlCache<string, { versionId: string; version: number } | null>;
  private readonly snapshots: TtlCache<string, AssistantSnapshot>;
  private readonly credentials: TtlCache<string, string | null>;
  private readonly cached: boolean;

  constructor(
    private readonly db: Db,
    private readonly keys: KeyProvider,
    opts: { cache?: boolean; now?: () => number } = {},
  ) {
    this.cached = opts.cache !== false;
    const now = opts.now ?? Date.now;
    this.keysByToken = new TtlCache('key', { max: 10_000, ttlMs: 30_000 }, now);
    this.keysById = new TtlCache('key', { max: 10_000, ttlMs: 30_000 }, now);
    this.releases = new TtlCache('release', { max: 10_000, ttlMs: 30_000 }, now);
    this.snapshots = new TtlCache('snapshot', { max: 200, ttlMs: null }, now);
    this.credentials = new TtlCache('credential', { max: 5_000, ttlMs: 5 * 60_000 }, now);
  }

  private load<K, V>(cache: TtlCache<K, V>, key: K, load: () => Promise<V>): Promise<V> {
    return this.cached ? cache.getOrLoad(key, load) : load();
  }

  async byToken(token: string | null, origin: string | null): Promise<KeyContext> {
    if (!token) throw new RuntimeError('invalid_session', 'Missing or malformed Authorization header', 401);
    // Unknown tokens are not cached: the IP limit bounds how often they reach the database.
    const key = this.cached ? this.keysByToken.get(token) ?? (await this.fetchKey(eq(schema.publishableKeys.publicToken, token))) : await loadKey(this.db, eq(schema.publishableKeys.publicToken, token));
    if (!key) throw new RuntimeError('invalid_session', 'Invalid or revoked token', 401);
    checkOrigin(key.key, origin);
    return key;
  }

  async byId(keyId: string, organizationId: string): Promise<KeyContext> {
    const key = this.cached ? this.keysById.get(keyId) ?? (await this.fetchKey(eq(schema.publishableKeys.id, keyId))) : await loadKey(this.db, eq(schema.publishableKeys.id, keyId));
    if (!key || key.organization.id !== organizationId) throw sessionEnded();
    return key;
  }

  private async fetchKey(where: SQL): Promise<KeyContext | null> {
    const key = await loadKey(this.db, where);
    if (key) {
      this.keysByToken.set(key.key.publicToken, key);
      this.keysById.set(key.key.id, key);
    }
    return key;
  }

  async chatContext(key: KeyContext, opts: { decrypt?: boolean } = {}): Promise<ChatContext> {
    const release = await this.release(key.environment.id);
    if (!release) {
      throw new RuntimeError('nothing_published', `Nothing is published to ${key.environment.name} yet. Publish the assistant in the console.`, 409);
    }
    const { snapshot } = release;
    if (!snapshot.model) {
      throw new RuntimeError('assistant_misconfigured', 'The published assistant has no provider configured. Add one and publish again.', 409);
    }

    let apiKey = '';
    if (opts.decrypt === false) {
      const [cred] = await this.db
        .select({ id: schema.providerCredentials.id })
        .from(schema.providerCredentials)
        .where(and(eq(schema.providerCredentials.id, snapshot.model.credentialId), eq(schema.providerCredentials.organizationId, key.organization.id)))
        .limit(1);
      if (!cred) throw missingCredential();
    } else {
      // Decrypted keys stay in this process's memory only, never in Redis or logs.
      const credentialId = snapshot.model.credentialId;
      const opened = await this.apiKey(key.organization.id, credentialId);
      if (opened === null) throw missingCredential();
      apiKey = opened;
    }

    const { organization } = key;
    const webhookSecret =
      opts.decrypt === false || snapshot.tools.length === 0
        ? null
        : // Keyed by the stored value, so a rotated secret is never served from the cache.
          await this.load(this.credentials, `webhook:${organization.id}:${organization.webhookSigningSecret}`, () => openWebhookSecret(this.keys, organization));

    return {
      ...key,
      webhookSecret,
      release: { versionId: release.versionId, version: release.version },
      snapshot,
      // Provider, model and base URL come from the snapshot, so a version keeps the settings it was published with.
      model: { provider: snapshot.model.provider, model: snapshot.model.model, baseUrl: snapshot.model.baseUrl, credentialId: snapshot.model.credentialId, apiKey },
      tools: snapshot.tools.map((t) => ({ id: t.id, name: t.name, description: t.description, parameters: t.inputSchema, webhookUrl: t.webhookUrl, renderAs: t.renderAs })),
    };
  }

  /** The decrypted API key of one of the organization's credentials, or null when it is gone. Cached like a chat credential. */
  async apiKey(organizationId: string, credentialId: string): Promise<string | null> {
    return this.load(this.credentials, `${organizationId}:${credentialId}`, async () => (await openCredential(this.db, this.keys, organizationId, credentialId))?.apiKey ?? null);
  }

  private async release(environmentId: string): Promise<Release | null> {
    const pointer = await this.load(this.releases, environmentId, async () => {
      const [row] = await this.db
        .select({ versionId: schema.assistantVersions.id, version: schema.assistantVersions.version })
        .from(schema.environments)
        .innerJoin(schema.assistantVersions, eq(schema.assistantVersions.id, schema.environments.activeVersionId))
        .where(eq(schema.environments.id, environmentId))
        .limit(1);
      return row ?? null;
    });
    if (!pointer) return null;
    const snapshot = await this.load(this.snapshots, pointer.versionId, async () => {
      const [row] = await this.db
        .select({ snapshot: schema.assistantVersions.snapshot })
        .from(schema.assistantVersions)
        .where(eq(schema.assistantVersions.id, pointer.versionId))
        .limit(1);
      if (!row) throw new RuntimeError('nothing_published', 'The published version no longer exists. Publish again.', 409);
      return parseSnapshot(row.snapshot);
    });
    return { ...pointer, snapshot };
  }

  /** Applies one console invalidation (see `@aivoy/bus`). */
  invalidate(target: InvalidationTarget) {
    switch (target.type) {
      case 'key': {
        const cached = this.keysById.get(target.id);
        if (cached) this.keysByToken.delete(cached.key.publicToken);
        this.keysById.delete(target.id);
        this.keysByToken.deleteWhere((k) => k.key.id === target.id);
        break;
      }
      case 'org':
        this.keysById.deleteWhere((k) => k.organization.id === target.id);
        this.keysByToken.deleteWhere((k) => k.organization.id === target.id);
        break;
      case 'env':
        this.releases.delete(target.id);
        break;
      case 'cred':
        this.credentials.deleteWhere((_v, k) => k.endsWith(`:${target.id}`));
        break;
      case 'ikey':
        break;
    }
  }
}

function missingCredential() {
  return new RuntimeError('assistant_misconfigured', 'The published version uses a provider credential that no longer exists. Publish again.', 409);
}
