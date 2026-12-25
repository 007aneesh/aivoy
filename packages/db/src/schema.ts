import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * An organization owns assistants, credentials, keys and members. v1 called
 * these tenants. `legacy_clerk_org_id` links an organization created in v1 to
 * its Clerk org (or `personal_<userId>`), so the Clerk adapter can bridge
 * members on first visit.
 */
export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    legacyClerkOrgId: text('legacy_clerk_org_id'),
    legacyClerkUserId: text('legacy_clerk_user_id'),
    name: text('name').notNull(),
    plan: text('plan').notNull().default('free'),
    /**
     * One HMAC secret per organization, used to sign every webhook aivoy
     * posts to the organization's tools.
     */
    webhookSigningSecret: text('webhook_signing_secret').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    legacyClerkOrgIdx: uniqueIndex('organizations_legacy_clerk_org_idx').on(t.legacyClerkOrgId),
  }),
);

/** One row per person who signs in to the console, keyed by their auth provider's subject. */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    authProvider: text('auth_provider').notNull(),
    authSubject: text('auth_subject').notNull(),
    email: text('email'),
    name: text('name'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  },
  (t) => ({
    subjectIdx: uniqueIndex('users_auth_subject_idx').on(t.authProvider, t.authSubject),
  }),
);

export const memberRoleEnum = pgEnum('member_role', ['owner', 'admin', 'editor', 'analyst', 'viewer']);

export const memberships = pgTable(
  'memberships',
  {
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: memberRoleEnum('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'memberships_pkey', columns: [t.organizationId, t.userId] }),
    userIdx: index('memberships_user_idx').on(t.userId),
  }),
);

/** Shareable invite links. Only the SHA-256 of the token is stored. */
export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    role: memberRoleEnum('role').notNull(),
    createdBy: uuid('created_by'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedBy: uuid('accepted_by'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tokenIdx: uniqueIndex('invites_token_hash_idx').on(t.tokenHash),
    orgIdx: index('invites_organization_idx').on(t.organizationId),
  }),
);

/**
 * A provider's name on the wire. `grok` reuses the OpenAI adapter under the
 * hood with `baseUrl` set to xAI; we store it separately so the dashboard
 * picker matches the user's mental model.
 */
export const providerEnum = pgEnum('provider', [
  'openai',
  'anthropic',
  'gemini',
  'grok',
]);

export const providerCredentials = pgTable(
  'provider_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    provider: providerEnum('provider').notNull(),
    label: text('label').notNull(),
    /**
     * The API key, AES-256-GCM encrypted with a per-credential data key
     * (`@aivoy/secrets`). Legacy v1 rows are sealed directly with the master
     * key and have `wrapped_key` null until `aivoy secrets rewrap` runs.
     */
    encryptedKey: text('encrypted_key').notNull(),
    /** The data key, wrapped by `key_provider` under master key `key_id`. */
    wrappedKey: text('wrapped_key'),
    keyProvider: text('key_provider'),
    keyId: text('key_id'),
    /** non-secret — model id (e.g. gpt-4o-mini, claude-sonnet-4-6, grok-3). */
    model: text('model').notNull(),
    /** non-secret — optional override of the provider's base URL. */
    baseUrl: text('base_url'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    organizationIdx: index('provider_credentials_organization_idx').on(t.organizationId),
  }),
);

/**
 * The editable draft of an organization's assistant. Chat never reads it:
 * publishing copies it into an immutable `assistant_versions` row, and each
 * environment points at one version. One per organization for now.
 */
export const assistants = pgTable(
  'assistants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull().default('Aivoy'),
    avatarUrl: text('avatar_url'),
    greeting: text('greeting'),
    suggestedPrompts: jsonb('suggested_prompts').$type<string[]>().default([]),
    /** Names of widget-built-in browser capabilities (e.g. 'getUserLocation')
     *  the assistant should expose to the LLM. Tenants opt in per-feature
     *  rather than carrying every capability for every tenant. */
    enabledClientTools: jsonb('enabled_client_tools').$type<string[]>().notNull().default([]),
    systemPrompt: text('system_prompt'),
    /** { accent, radius, position, mode } — all optional. */
    theme: jsonb('theme').$type<Record<string, unknown>>().default({}),
    /** Which provider_credentials row to use. */
    providerCredentialId: uuid('provider_credential_id').references(
      () => providerCredentials.id,
      { onDelete: 'set null' },
    ),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => ({
    organizationIdx: uniqueIndex('assistants_organization_idx').on(t.organizationId),
  }),
);

/**
 * An immutable published snapshot of an assistant (`@aivoy/core`
 * AssistantSnapshot). A database trigger rejects UPDATE. History columns hold
 * user ids without foreign keys so deleting a user never rewrites history.
 */
export const assistantVersions = pgTable(
  'assistant_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    assistantId: uuid('assistant_id')
      .notNull()
      .references(() => assistants.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    note: text('note'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    versionIdx: uniqueIndex('assistant_versions_assistant_version_idx').on(t.assistantId, t.version),
    organizationIdx: index('assistant_versions_organization_idx').on(t.organizationId),
  }),
);

/** Each organization has `development` and `production`. Chat reads the active version of the key's environment. */
export const environments = pgTable(
  'environments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    activeVersionId: uuid('active_version_id').references(() => assistantVersions.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    slugIdx: uniqueIndex('environments_organization_slug_idx').on(t.organizationId, t.slug),
  }),
);

export const releaseActionEnum = pgEnum('release_action', ['publish', 'promote', 'rollback']);

/** History of every move of an environment's active version. */
export const releases = pgTable(
  'releases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => assistantVersions.id, { onDelete: 'cascade' }),
    previousVersionId: uuid('previous_version_id'),
    action: releaseActionEnum('action').notNull(),
    actorUserId: uuid('actor_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    environmentTimeIdx: index('releases_environment_time_idx').on(t.environmentId, t.createdAt),
  }),
);

/**
 * Append-only record of who did what. A trigger rejects UPDATE. `metadata`
 * never holds secrets. `actor_label` keeps the actor's email (or `system`) at
 * the time, so the log stays readable after a user is deleted.
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id'),
    actorLabel: text('actor_label').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    organizationTimeIdx: index('audit_events_organization_time_idx').on(t.organizationId, t.createdAt),
  }),
);

/**
 * Tools-as-webhooks. The LLM gets the JSON schema; on a tool_call we POST
 * { name, args, ctx } to webhookUrl with an HMAC signature derived from
 * webhookSecret, then feed the response back into the stream.
 */
export const tools = pgTable(
  'tools',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    webhookUrl: text('webhook_url').notNull(),
    /** JSON Schema for the tool's input. Validated against the LLM's call
     * server-side before invoking the webhook. */
    inputSchema: jsonb('input_schema').$type<Record<string, unknown>>().notNull(),
    /** Optional: render the tool result as a card type in the widget. */
    renderAs: text('render_as'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    organizationNameIdx: uniqueIndex('tools_organization_name_idx').on(t.organizationId, t.name),
  }),
);

/**
 * Publishable keys used by the embedded widget (v1: integration tokens). The
 * `publicToken` ends up in client code (prefixed `pk_`). Each key belongs to
 * one environment. `allowedOrigins` is enforced by the chat route.
 */
export const publishableKeys = pgTable(
  'publishable_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    publicToken: text('public_token').notNull(),
    label: text('label').notNull().default('default'),
    allowedOrigins: jsonb('allowed_origins').$type<string[]>().notNull().default([]),
    monthlyMessageCap: integer('monthly_message_cap'),
    /** Daily input+output token cap. NULL = unlimited. Resets every UTC day. */
    dailyTokenCap: integer('daily_token_cap'),
    /** Hard ceiling on tokens spent in a single turn (one user message). NULL = unlimited. */
    perTurnTokenCap: integer('per_turn_token_cap'),
    /** Rate-limit overrides. NULL uses the instance default (docs/architecture/m3-plan.md, M3b). */
    sessionsPerMinute: integer('sessions_per_minute'),
    messagesPerMinute: integer('messages_per_minute'),
    messagesPerSession: integer('messages_per_session'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    publicTokenIdx: uniqueIndex('publishable_keys_public_token_idx').on(t.publicToken),
    organizationIdx: index('publishable_keys_organization_idx').on(t.organizationId),
    environmentIdx: index('publishable_keys_environment_idx').on(t.environmentId),
  }),
);

/**
 * One row per completed turn (tracked at message_received time). Aggregations
 * for the dashboard run off this table.
 */
export const usageEvents = pgTable(
  'usage_events',
  {
    id: bigint('id', { mode: 'bigint' })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    keyId: uuid('key_id')
      .notNull()
      .references(() => publishableKeys.id, { onDelete: 'cascade' }),
    provider: providerEnum('provider').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** Cents × 1000 (so 1 = $0.00001). Optional — set when we know rates. */
    costMicroCents: bigint('cost_micro_cents', { mode: 'bigint' }),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    organizationTimeIdx: index('usage_events_organization_time_idx').on(t.organizationId, t.createdAt),
    keyTimeIdx: index('usage_events_key_time_idx').on(t.keyId, t.createdAt),
  }),
);

// --- Runtime (v2 M3) ---------------------------------------------------------

export const conversationSourceEnum = pgEnum('conversation_source', ['v2', 'v1']);
export const messageRoleEnum = pgEnum('message_role', ['user', 'assistant', 'tool']);
export const runStatusEnum = pgEnum('run_status', ['queued', 'running', 'awaiting_client_tool', 'completed', 'failed', 'cancelled']);

/**
 * A server-side conversation. It keeps answering with the version it started
 * on only for the run in flight; each new run reads the environment's active
 * version. `session_id` is the anonymous session; M3b links end users.
 */
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    keyId: uuid('key_id').references(() => publishableKeys.id, { onDelete: 'set null' }),
    sessionId: text('session_id').notNull(),
    /** Set when the session is identified; the end user sees the conversation from any session. */
    endUserId: uuid('end_user_id').references(() => endUsers.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    organizationTimeIdx: index('conversations_organization_time_idx').on(t.organizationId, t.createdAt),
    sessionIdx: index('conversations_session_idx').on(t.sessionId),
    endUserTimeIdx: index('conversations_end_user_time_idx').on(t.endUserId, t.lastMessageAt).where(sql`end_user_id is not null`),
  }),
);

/**
 * Turns in model form, in order. `content` holds the text, tool calls or tool
 * result for its role; the protocol's display parts are projected from it.
 *
 * Partitioned by month on `conversation_created_at` (migration 0007), so all
 * of a conversation's messages share a partition and `(conversation_id, seq)`
 * stays unique. `conversations.created_at` and `runs.created_at` are partition
 * keys of their children and must never be updated. drizzle-kit does not model partitioning: the migration
 * creates the partitioned table by hand.
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').notNull().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    conversationCreatedAt: timestamp('conversation_created_at', { withTimezone: true }).notNull(),
    seq: integer('seq').notNull(),
    role: messageRoleEnum('role').notNull(),
    content: jsonb('content').notNull(),
    runId: uuid('run_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'messages_pkey', columns: [t.conversationId, t.seq, t.conversationCreatedAt] }),
  }),
);

/**
 * One agent run per user message (or per v1 request). `state` holds what a
 * paused run needs to resume on any instance: pending client tool calls and
 * the history so far.
 */
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
    keyId: uuid('key_id').references(() => publishableKeys.id, { onDelete: 'set null' }),
    versionId: uuid('version_id').notNull(),
    source: conversationSourceEnum('source').notNull(),
    status: runStatusEnum('status').notNull().default('queued'),
    stopReason: text('stop_reason'),
    errorCode: text('error_code'),
    provider: text('provider'),
    model: text('model'),
    steps: integer('steps').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costMicros: bigint('cost_micros', { mode: 'number' }),
    firstTokenMs: integer('first_token_ms'),
    state: jsonb('state'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => ({
    conversationTimeIdx: index('runs_conversation_time_idx').on(t.conversationId, t.createdAt),
    organizationTimeIdx: index('runs_organization_time_idx').on(t.organizationId, t.createdAt),
    activeIdx: index('runs_active_idx')
      .on(t.status)
      .where(sql`status in ('queued', 'running', 'awaiting_client_tool')`),
    // Concurrent-run limit per organization counts these.
    organizationActiveIdx: index('runs_organization_active_idx')
      .on(t.organizationId)
      .where(sql`status in ('queued', 'running', 'awaiting_client_tool')`),
    sourceTimeIdx: index('runs_v1_time_idx').on(t.createdAt).where(sql`conversation_id is null`),
    // At most one active run per conversation: a second send waits for the first to finish.
    conversationActiveIdx: uniqueIndex('runs_conversation_active_idx')
      .on(t.conversationId)
      .where(sql`status in ('queued', 'running', 'awaiting_client_tool')`),
  }),
);

/**
 * Append-only event log of a run. `seq` is the SSE event id; resume replays
 * from here. Partitioned by month on `run_created_at` (migration 0007): all
 * of a run's steps share a partition, so `(run_id, seq)` stays unique.
 */
export const runSteps = pgTable(
  'run_steps',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    runCreatedAt: timestamp('run_created_at', { withTimezone: true }).notNull(),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'run_steps_pkey', columns: [t.runId, t.seq, t.runCreatedAt] }),
  }),
);

/**
 * Per-environment HS256 secrets that customers' backends sign identity JWTs
 * with. The JWT header's `kid` selects the key, so two can be active during
 * a rotation. The secret is sealed like provider credentials.
 */
export const identitySigningKeys = pgTable(
  'identity_signing_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    kid: text('kid').notNull(),
    encryptedSecret: text('encrypted_secret').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    keyProvider: text('key_provider').notNull(),
    keyId: text('key_id').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    kidIdx: uniqueIndex('identity_signing_keys_kid_idx').on(t.kid),
    environmentIdx: index('identity_signing_keys_environment_idx').on(t.environmentId),
  }),
);

/** End users identified by a customer's identity JWT. `external_id` is the JWT `sub`. */
export const endUsers = pgTable(
  'end_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    email: text('email'),
    name: text('name'),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull().default({}),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    externalIdx: uniqueIndex('end_users_environment_external_idx').on(t.environmentId, t.externalId),
  }),
);

/**
 * Widget sessions. The session token is stateless for reads; this row makes
 * refresh, revocation and the messages-per-session limit possible.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    keyId: uuid('key_id')
      .notNull()
      .references(() => publishableKeys.id, { onDelete: 'cascade' }),
    endUserId: uuid('end_user_id').references(() => endUsers.id, { onDelete: 'set null' }),
    origin: text('origin'),
    messageCount: integer('message_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** Absolute end: refresh never extends a session past it. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    expiresIdx: index('sessions_expires_idx').on(t.expiresAt),
    endUserIdx: index('sessions_end_user_idx').on(t.endUserId).where(sql`end_user_id is not null`),
  }),
);

/** Per-organization limit overrides. NULL uses the instance default. */
export const organizationLimits = pgTable('organization_limits', {
  organizationId: uuid('organization_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  messagesPerMinute: integer('messages_per_minute'),
  concurrentRuns: integer('concurrent_runs'),
  monthlyMessageCap: integer('monthly_message_cap'),
  dailyTokenBudget: integer('daily_token_budget'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Token buckets for the Postgres rate limiter. UNLOGGED (migration 0007):
 * counters need no crash safety and skip the WAL.
 */
export const rateLimitBuckets = pgTable('rate_limit_buckets', {
  key: text('key').primaryKey(),
  tokens: doublePrecision('tokens').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Row helpers for the type-safe selects in the rest of the app.
export type Organization = typeof organizations.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Invite = typeof invites.$inferSelect;
export type Environment = typeof environments.$inferSelect;
export type AssistantVersion = typeof assistantVersions.$inferSelect;
export type Release = typeof releases.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type ProviderCredential = typeof providerCredentials.$inferSelect;
export type Assistant = typeof assistants.$inferSelect;
export type Tool = typeof tools.$inferSelect;
export type PublishableKey = typeof publishableKeys.$inferSelect;
export type UsageEvent = typeof usageEvents.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type Run = typeof runs.$inferSelect;
export type RunStep = typeof runSteps.$inferSelect;
export type IdentitySigningKey = typeof identitySigningKeys.$inferSelect;
export type EndUser = typeof endUsers.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type OrganizationLimits = typeof organizationLimits.$inferSelect;

export const _migrationGuard = sql`-- intentionally empty`;
