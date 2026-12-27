-- v2 M3b (docs/architecture/m3-plan.md): identity signing keys, end users,
-- sessions, per-organization and per-key limits, the Postgres rate limiter's
-- buckets, and monthly partitioning of messages and run_steps.
--
-- drizzle-kit does not model partitioning or UNLOGGED tables. The table and
-- index statements below the partition section are generated; the partition
-- section is written by hand and converts the M3a tables in place.
--
-- Rollback: DROP TABLE rate_limit_buckets, organization_limits, sessions,
-- identity_signing_keys; ALTER TABLE conversations DROP COLUMN end_user_id;
-- DROP TABLE end_users; ALTER TABLE publishable_keys DROP COLUMN
-- sessions_per_minute, DROP COLUMN messages_per_minute, DROP COLUMN
-- messages_per_session. To un-partition, copy messages and run_steps into
-- plain tables with the 0006 shape.
CREATE TABLE IF NOT EXISTS "end_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"email" text,
	"name" text,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "identity_signing_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"kid" text NOT NULL,
	"encrypted_secret" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"key_provider" text NOT NULL,
	"key_id" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "organization_limits" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"messages_per_minute" integer,
	"concurrent_runs" integer,
	"monthly_message_cap" integer,
	"daily_token_budget" integer,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNLOGGED TABLE IF NOT EXISTS "rate_limit_buckets" (
	"key" text PRIMARY KEY NOT NULL,
	"tokens" double precision NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"end_user_id" uuid,
	"origin" text,
	"message_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "end_user_id" uuid;--> statement-breakpoint
ALTER TABLE "publishable_keys" ADD COLUMN "sessions_per_minute" integer;--> statement-breakpoint
ALTER TABLE "publishable_keys" ADD COLUMN "messages_per_minute" integer;--> statement-breakpoint
ALTER TABLE "publishable_keys" ADD COLUMN "messages_per_session" integer;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "end_users" ADD CONSTRAINT "end_users_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "end_users" ADD CONSTRAINT "end_users_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "identity_signing_keys" ADD CONSTRAINT "identity_signing_keys_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "identity_signing_keys" ADD CONSTRAINT "identity_signing_keys_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "identity_signing_keys" ADD CONSTRAINT "identity_signing_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "organization_limits" ADD CONSTRAINT "organization_limits_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "organization_limits" ADD CONSTRAINT "organization_limits_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sessions" ADD CONSTRAINT "sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sessions" ADD CONSTRAINT "sessions_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sessions" ADD CONSTRAINT "sessions_key_id_publishable_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."publishable_keys"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sessions" ADD CONSTRAINT "sessions_end_user_id_end_users_id_fk" FOREIGN KEY ("end_user_id") REFERENCES "public"."end_users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "end_users_environment_external_idx" ON "end_users" USING btree ("environment_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "identity_signing_keys_kid_idx" ON "identity_signing_keys" USING btree ("kid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "identity_signing_keys_environment_idx" ON "identity_signing_keys" USING btree ("environment_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_end_user_idx" ON "sessions" USING btree ("end_user_id") WHERE end_user_id is not null;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "conversations" ADD CONSTRAINT "conversations_end_user_id_end_users_id_fk" FOREIGN KEY ("end_user_id") REFERENCES "public"."end_users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversations_session_idx" ON "conversations" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversations_end_user_time_idx" ON "conversations" USING btree ("end_user_id","last_message_at") WHERE end_user_id is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_organization_active_idx" ON "runs" USING btree ("organization_id") WHERE status in ('queued', 'running', 'awaiting_client_tool');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_v1_time_idx" ON "runs" USING btree ("created_at") WHERE conversation_id is null;--> statement-breakpoint

--> statement-breakpoint
-- Partition helpers. Partitions are monthly in UTC and named <table>_pYYYY_MM.
-- The runtime's maintenance job calls both functions; see packages/runtime-core/src/maintenance.ts.
CREATE OR REPLACE FUNCTION aivoy_ensure_partitions(parent text, from_ts timestamptz, months_ahead int)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  -- Month arithmetic on timestamp (UTC wall clock), so the session time zone never moves a bound.
  month_start timestamp := date_trunc('month', from_ts AT TIME ZONE 'UTC');
  last_start timestamp := date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => months_ahead);
  name text;
  created int := 0;
BEGIN
  WHILE month_start <= last_start LOOP
    name := format('%s_p%s', parent, to_char(month_start, 'YYYY_MM'));
    IF to_regclass(name) IS NULL THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)', name, parent,
        month_start AT TIME ZONE 'UTC', (month_start + interval '1 month') AT TIME ZONE 'UTC');
      created := created + 1;
    END IF;
    month_start := month_start + interval '1 month';
  END LOOP;
  RETURN created;
END $$;
--> statement-breakpoint
-- Drops the monthly partitions of `parent` that end at or before `cutoff`. Never touches the default partition.
CREATE OR REPLACE FUNCTION aivoy_drop_partitions_before(parent text, cutoff timestamptz)
RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  part text;
BEGIN
  FOR part IN
    SELECT c.relname FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = parent::regclass AND c.relname ~ ('^' || parent || '_p[0-9]{4}_[0-9]{2}$')
    ORDER BY c.relname
  LOOP
    IF (to_date(right(part, 7) || '_01', 'YYYY_MM_DD')::timestamp + interval '1 month') AT TIME ZONE 'UTC' <= cutoff THEN
      EXECUTE format('DROP TABLE %I', part);
      RETURN NEXT part;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- messages: partitioned by the conversation's creation time, so one
-- conversation's messages share a partition and (conversation_id, seq) stays unique.
ALTER TABLE "messages" RENAME TO "messages_m3a";
--> statement-breakpoint
ALTER TABLE "messages_m3a" RENAME CONSTRAINT "messages_pkey" TO "messages_m3a_pkey";
--> statement-breakpoint
ALTER INDEX "messages_conversation_seq_idx" RENAME TO "messages_m3a_conversation_seq_idx";
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"conversation_created_at" timestamp with time zone NOT NULL,
	"seq" integer NOT NULL,
	"role" "message_role" NOT NULL,
	"content" jsonb NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_pkey" PRIMARY KEY("conversation_id","seq","conversation_created_at")
) PARTITION BY RANGE ("conversation_created_at");
--> statement-breakpoint
SELECT aivoy_ensure_partitions('messages', coalesce((SELECT min(c.created_at) FROM "messages_m3a" m JOIN "conversations" c ON c.id = m.conversation_id), now()), 3);
--> statement-breakpoint
CREATE TABLE "messages_default" PARTITION OF "messages" DEFAULT;
--> statement-breakpoint
INSERT INTO "messages" ("id", "conversation_id", "conversation_created_at", "seq", "role", "content", "run_id", "created_at")
SELECT m.id, m.conversation_id, c.created_at, m.seq, m.role, m.content, m.run_id, m.created_at
FROM "messages_m3a" m JOIN "conversations" c ON c.id = m.conversation_id;
--> statement-breakpoint
DROP TABLE "messages_m3a";
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- run_steps: partitioned by the run's creation time, so one run's steps
-- share a partition and (run_id, seq) stays unique.
ALTER TABLE "run_steps" RENAME TO "run_steps_m3a";
--> statement-breakpoint
ALTER TABLE "run_steps_m3a" RENAME CONSTRAINT "run_steps_pkey" TO "run_steps_m3a_pkey";
--> statement-breakpoint
CREATE TABLE "run_steps" (
	"run_id" uuid NOT NULL,
	"run_created_at" timestamp with time zone NOT NULL,
	"seq" integer NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_steps_pkey" PRIMARY KEY("run_id","seq","run_created_at")
) PARTITION BY RANGE ("run_created_at");
--> statement-breakpoint
SELECT aivoy_ensure_partitions('run_steps', coalesce((SELECT min(r.created_at) FROM "run_steps_m3a" s JOIN "runs" r ON r.id = s.run_id), now()), 3);
--> statement-breakpoint
CREATE TABLE "run_steps_default" PARTITION OF "run_steps" DEFAULT;
--> statement-breakpoint
INSERT INTO "run_steps" ("run_id", "run_created_at", "seq", "type", "payload", "created_at")
SELECT s.run_id, r.created_at, s.seq, s.type, s.payload, s.created_at
FROM "run_steps_m3a" s JOIN "runs" r ON r.id = s.run_id;
--> statement-breakpoint
DROP TABLE "run_steps_m3a";
--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Token bucket for the Postgres rate limiter (Redis runs the same algorithm in Lua).
-- Refills at `rate` tokens per second up to `capacity`, then takes one token if
-- available. The row lock makes concurrent takes on one bucket serial.
CREATE OR REPLACE FUNCTION aivoy_take_token(bucket text, capacity double precision, rate double precision)
RETURNS TABLE (allowed boolean, tokens double precision) LANGUAGE plpgsql AS $$
DECLARE
  current double precision;
  last timestamptz;
  now_ts timestamptz := clock_timestamp();
BEGIN
  INSERT INTO rate_limit_buckets AS b (key, tokens, updated_at) VALUES (bucket, capacity, now_ts)
  ON CONFLICT (key) DO NOTHING;
  SELECT b.tokens, b.updated_at INTO current, last FROM rate_limit_buckets b WHERE b.key = bucket FOR UPDATE;
  current := least(capacity, current + greatest(0, extract(epoch FROM now_ts - last)) * rate);
  allowed := current >= 1;
  IF allowed THEN current := current - 1; END IF;
  UPDATE rate_limit_buckets SET tokens = current, updated_at = now_ts WHERE key = bucket;
  tokens := current;
  RETURN NEXT;
END $$;
