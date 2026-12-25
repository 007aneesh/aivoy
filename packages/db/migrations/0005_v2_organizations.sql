-- v2 data model (docs/architecture/m2-plan.md). Renames v1 tables in place,
-- adds organizations' members, environments, immutable assistant versions,
-- releases and the audit log, then backfills them so every v1 tenant keeps
-- answering chat exactly as before. The migrator runs this in one transaction.

-- 1. tenants -> organizations
ALTER TABLE "tenants" RENAME TO "organizations";--> statement-breakpoint
ALTER TABLE "organizations" RENAME CONSTRAINT "tenants_pkey" TO "organizations_pkey";--> statement-breakpoint
ALTER TABLE "organizations" RENAME COLUMN "clerk_org_id" TO "legacy_clerk_org_id";--> statement-breakpoint
ALTER TABLE "organizations" RENAME COLUMN "clerk_user_id" TO "legacy_clerk_user_id";--> statement-breakpoint
ALTER TABLE "organizations" ALTER COLUMN "legacy_clerk_org_id" DROP NOT NULL;--> statement-breakpoint
ALTER INDEX "tenants_clerk_org_idx" RENAME TO "organizations_legacy_clerk_org_idx";--> statement-breakpoint

-- 2. tenant_id -> organization_id
ALTER TABLE "provider_credentials" RENAME COLUMN "tenant_id" TO "organization_id";--> statement-breakpoint
ALTER TABLE "provider_credentials" RENAME CONSTRAINT "provider_credentials_tenant_id_tenants_id_fk" TO "provider_credentials_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER INDEX "provider_credentials_tenant_idx" RENAME TO "provider_credentials_organization_idx";--> statement-breakpoint
ALTER TABLE "assistants" RENAME COLUMN "tenant_id" TO "organization_id";--> statement-breakpoint
ALTER TABLE "assistants" RENAME CONSTRAINT "assistants_tenant_id_tenants_id_fk" TO "assistants_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER INDEX "assistants_tenant_idx" RENAME TO "assistants_organization_idx";--> statement-breakpoint
ALTER TABLE "tools" RENAME COLUMN "tenant_id" TO "organization_id";--> statement-breakpoint
ALTER TABLE "tools" RENAME CONSTRAINT "tools_tenant_id_tenants_id_fk" TO "tools_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER INDEX "tools_tenant_name_idx" RENAME TO "tools_organization_name_idx";--> statement-breakpoint
ALTER TABLE "usage_events" RENAME COLUMN "tenant_id" TO "organization_id";--> statement-breakpoint
ALTER TABLE "usage_events" RENAME CONSTRAINT "usage_events_tenant_id_tenants_id_fk" TO "usage_events_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER INDEX "usage_events_tenant_time_idx" RENAME TO "usage_events_organization_time_idx";--> statement-breakpoint

-- 3. integration_tokens -> publishable_keys, usage_events.token_id -> key_id
ALTER TABLE "integration_tokens" RENAME TO "publishable_keys";--> statement-breakpoint
ALTER TABLE "publishable_keys" RENAME CONSTRAINT "integration_tokens_pkey" TO "publishable_keys_pkey";--> statement-breakpoint
ALTER TABLE "publishable_keys" RENAME COLUMN "tenant_id" TO "organization_id";--> statement-breakpoint
ALTER TABLE "publishable_keys" RENAME CONSTRAINT "integration_tokens_tenant_id_tenants_id_fk" TO "publishable_keys_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER INDEX "integration_tokens_public_idx" RENAME TO "publishable_keys_public_token_idx";--> statement-breakpoint
ALTER INDEX "integration_tokens_tenant_idx" RENAME TO "publishable_keys_organization_idx";--> statement-breakpoint
ALTER TABLE "usage_events" RENAME COLUMN "token_id" TO "key_id";--> statement-breakpoint
ALTER TABLE "usage_events" RENAME CONSTRAINT "usage_events_token_id_integration_tokens_id_fk" TO "usage_events_key_id_publishable_keys_id_fk";--> statement-breakpoint
ALTER INDEX "usage_events_token_time_idx" RENAME TO "usage_events_key_time_idx";--> statement-breakpoint

-- 4. Changed tables
ALTER TABLE "assistants" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "assistants" ADD COLUMN "updated_by" uuid;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD COLUMN "wrapped_key" text;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD COLUMN "key_provider" text;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD COLUMN "key_id" text;--> statement-breakpoint

-- 5. New tables
CREATE TYPE "public"."member_role" AS ENUM('owner', 'admin', 'editor', 'analyst', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."release_action" AS ENUM('publish', 'promote', 'rollback');--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"auth_provider" text NOT NULL,
	"auth_subject" text NOT NULL,
	"email" text,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone
);--> statement-breakpoint
CREATE UNIQUE INDEX "users_auth_subject_idx" ON "users" USING btree ("auth_provider","auth_subject");--> statement-breakpoint
CREATE TABLE "memberships" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "member_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_pkey" PRIMARY KEY("organization_id","user_id")
);--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memberships_user_idx" ON "memberships" USING btree ("user_id");--> statement-breakpoint
CREATE TABLE "invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"role" "member_role" NOT NULL,
	"created_by" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_by" uuid,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invites_token_hash_idx" ON "invites" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "invites_organization_idx" ON "invites" USING btree ("organization_id");--> statement-breakpoint
CREATE TABLE "assistant_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"assistant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"schema_version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "assistant_versions" ADD CONSTRAINT "assistant_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_versions" ADD CONSTRAINT "assistant_versions_assistant_id_assistants_id_fk" FOREIGN KEY ("assistant_id") REFERENCES "public"."assistants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_versions_assistant_version_idx" ON "assistant_versions" USING btree ("assistant_id","version");--> statement-breakpoint
CREATE INDEX "assistant_versions_organization_idx" ON "assistant_versions" USING btree ("organization_id");--> statement-breakpoint
CREATE TABLE "environments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"active_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_active_version_id_assistant_versions_id_fk" FOREIGN KEY ("active_version_id") REFERENCES "public"."assistant_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "environments_organization_slug_idx" ON "environments" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE TABLE "releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"previous_version_id" uuid,
	"action" "release_action" NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_version_id_assistant_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."assistant_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "releases_environment_time_idx" ON "releases" USING btree ("environment_id","created_at");--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_label" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_organization_time_idx" ON "audit_events" USING btree ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "publishable_keys" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "publishable_keys" ADD CONSTRAINT "publishable_keys_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "publishable_keys_environment_idx" ON "publishable_keys" USING btree ("environment_id");--> statement-breakpoint

-- 6. Immutability. Versions and audit events can be deleted with their
-- organization but never changed.
CREATE OR REPLACE FUNCTION "aivoy_reject_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "assistant_versions_immutable" BEFORE UPDATE ON "assistant_versions" FOR EACH ROW EXECUTE FUNCTION "aivoy_reject_update"();--> statement-breakpoint
CREATE TRIGGER "audit_events_immutable" BEFORE UPDATE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION "aivoy_reject_update"();--> statement-breakpoint

-- 7. Backfill: both environments for every organization.
INSERT INTO "environments" ("organization_id", "slug", "name")
SELECT o."id", e."slug", e."name"
FROM "organizations" o
CROSS JOIN (VALUES ('development', 'Development'), ('production', 'Production')) AS e("slug", "name");--> statement-breakpoint

-- 8. Backfill: personal organizations get their user as owner. Team
-- organizations are bridged from Clerk on first visit.
INSERT INTO "users" ("auth_provider", "auth_subject")
SELECT DISTINCT 'clerk', COALESCE(o."legacy_clerk_user_id", substring(o."legacy_clerk_org_id" FROM 10))
FROM "organizations" o
WHERE o."legacy_clerk_org_id" LIKE 'personal\_%'
ON CONFLICT ("auth_provider", "auth_subject") DO NOTHING;--> statement-breakpoint
INSERT INTO "memberships" ("organization_id", "user_id", "role")
SELECT o."id", u."id", 'owner'
FROM "organizations" o
JOIN "users" u
  ON u."auth_provider" = 'clerk'
 AND u."auth_subject" = COALESCE(o."legacy_clerk_user_id", substring(o."legacy_clerk_org_id" FROM 10))
WHERE o."legacy_clerk_org_id" LIKE 'personal\_%';--> statement-breakpoint

-- 9. Backfill: every organization gets a draft. v1 chat used defaults when
-- there was no row; the new row carries the same name.
INSERT INTO "assistants" ("organization_id", "name")
SELECT o."id", 'Ask Aivoy'
FROM "organizations" o
WHERE NOT EXISTS (SELECT 1 FROM "assistants" a WHERE a."organization_id" = o."id");--> statement-breakpoint

-- 10. Backfill: version 1 is what v1 chat serves today: the assistant row,
-- the credential chat resolves (the assistant's own, else the newest), and
-- the enabled tools sorted by name. Shape: @aivoy/core AssistantSnapshot.
INSERT INTO "assistant_versions" ("organization_id", "assistant_id", "version", "schema_version", "snapshot", "note")
SELECT
  a."organization_id",
  a."id",
  1,
  1,
  jsonb_build_object(
    'schemaVersion', 1,
    'persona', jsonb_build_object(
      'name', COALESCE(NULLIF(a."name", ''), 'Ask Aivoy'),
      'avatarUrl', CASE WHEN a."avatar_url" ~ '^\s*$' THEN NULL ELSE a."avatar_url" END,
      'greeting', CASE WHEN a."greeting" ~ '^\s*$' THEN NULL ELSE a."greeting" END,
      'suggestedPrompts', COALESCE(a."suggested_prompts", '[]'::jsonb),
      'instructions', CASE WHEN a."system_prompt" ~ '^\s*$' THEN NULL ELSE a."system_prompt" END
    ),
    'model', (
      SELECT jsonb_build_object('credentialId', c."id"::text, 'provider', c."provider"::text, 'model', c."model", 'baseUrl', c."base_url")
      FROM "provider_credentials" c
      WHERE c."organization_id" = a."organization_id"
      ORDER BY COALESCE(c."id" = a."provider_credential_id", false) DESC, c."created_at" DESC
      LIMIT 1
    ),
    'tools', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('id', t."id"::text, 'name', t."name", 'description', t."description", 'inputSchema', t."input_schema", 'webhookUrl', t."webhook_url", 'renderAs', t."render_as")
        ORDER BY t."name" COLLATE "C"
      )
      FROM "tools" t
      WHERE t."organization_id" = a."organization_id" AND t."enabled"
    ), '[]'::jsonb),
    'ui', jsonb_build_object(
      'theme', COALESCE(a."theme", '{}'::jsonb),
      'enabledClientTools', a."enabled_client_tools"
    )
  ),
  'Migrated from v1'
FROM "assistants" a;--> statement-breakpoint

-- 11. Backfill: release version 1 to both environments.
INSERT INTO "releases" ("organization_id", "environment_id", "version_id", "action")
SELECT e."organization_id", e."id", v."id", 'publish'
FROM "environments" e
JOIN "assistant_versions" v ON v."organization_id" = e."organization_id";--> statement-breakpoint
UPDATE "environments" e
SET "active_version_id" = v."id"
FROM "assistant_versions" v
WHERE v."organization_id" = e."organization_id";--> statement-breakpoint

-- 12. Backfill: existing keys serve production.
UPDATE "publishable_keys" k
SET "environment_id" = e."id"
FROM "environments" e
WHERE e."organization_id" = k."organization_id" AND e."slug" = 'production';--> statement-breakpoint
ALTER TABLE "publishable_keys" ALTER COLUMN "environment_id" SET NOT NULL;--> statement-breakpoint

-- 13. One audit row per organization records the migration.
INSERT INTO "audit_events" ("organization_id", "actor_label", "action", "metadata")
SELECT o."id", 'system', 'organization.migrated_v2', '{"from": "v1"}'::jsonb
FROM "organizations" o;
