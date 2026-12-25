-- v2 M5a (docs/architecture/m5-plan.md): knowledge collections, sources,
-- documents, original files and searchable chunks.
--
-- Needs pgvector 0.8 or later and, the first time, a role that may create
-- extensions. Only new tables: no existing table is changed or locked, apart
-- from the brief lock a new foreign key takes on organizations and
-- provider_credentials.
--
-- Rollback: DROP TABLE kb_chunks, kb_documents, kb_blobs, kb_sources,
-- kb_collections; DROP TYPE kb_blob_storage, kb_document_status,
-- kb_source_status, kb_source_type; DROP SCHEMA pgboss CASCADE (the job queue,
-- created by `aivoy migrate`). The vector extension can stay.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
  RAISE EXCEPTION 'aivoy needs the pgvector extension (0.8 or later), which this Postgres server does not have'
   USING HINT = 'Install pgvector or use the pgvector/pgvector image, then run the migration again.';
 END IF;
END $$;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
DO $$ BEGIN
 IF (SELECT string_to_array(split_part(extversion, '-', 1), '.')::int[] FROM pg_extension WHERE extname = 'vector') < ARRAY[0, 8] THEN
  RAISE EXCEPTION 'aivoy needs pgvector 0.8 or later, this database has %', (SELECT extversion FROM pg_extension WHERE extname = 'vector')
   USING HINT = 'Upgrade pgvector on the server, run ALTER EXTENSION vector UPDATE, then run the migration again.';
 END IF;
END $$;
--> statement-breakpoint
CREATE TYPE "public"."kb_blob_storage" AS ENUM('postgres', 's3');--> statement-breakpoint
CREATE TYPE "public"."kb_document_status" AS ENUM('pending', 'processing', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."kb_source_status" AS ENUM('idle', 'syncing', 'failed');--> statement-breakpoint
CREATE TYPE "public"."kb_source_type" AS ENUM('upload', 'crawl', 'text');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kb_blobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"storage" "kb_blob_storage" NOT NULL,
	"storage_key" text,
	"data" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kb_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"heading_path" jsonb NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"tokens" integer NOT NULL,
	"embedding" vector(1536) NOT NULL,
	"search" "tsvector" NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kb_collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"embedding_credential_id" uuid NOT NULL,
	"embedding_model" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kb_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"uri" text NOT NULL,
	"title" text NOT NULL,
	"mime_type" text NOT NULL,
	"status" "kb_document_status" DEFAULT 'pending' NOT NULL,
	"error" text,
	"blob_id" uuid,
	"content_hash" text,
	"version" integer DEFAULT 0 NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"token_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kb_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"type" "kb_source_type" NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "kb_source_status" DEFAULT 'idle' NOT NULL,
	"error" text,
	"resync_hours" integer,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_blobs" ADD CONSTRAINT "kb_blobs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_chunks" ADD CONSTRAINT "kb_chunks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_chunks" ADD CONSTRAINT "kb_chunks_collection_id_kb_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."kb_collections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_chunks" ADD CONSTRAINT "kb_chunks_document_id_kb_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."kb_documents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_collections" ADD CONSTRAINT "kb_collections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_collections" ADD CONSTRAINT "kb_collections_embedding_credential_id_provider_credentials_id_fk" FOREIGN KEY ("embedding_credential_id") REFERENCES "public"."provider_credentials"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_documents" ADD CONSTRAINT "kb_documents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_documents" ADD CONSTRAINT "kb_documents_collection_id_kb_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."kb_collections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_documents" ADD CONSTRAINT "kb_documents_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_documents" ADD CONSTRAINT "kb_documents_blob_id_kb_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."kb_blobs"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_sources" ADD CONSTRAINT "kb_sources_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "kb_sources" ADD CONSTRAINT "kb_sources_collection_id_kb_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."kb_collections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_blobs_organization_idx" ON "kb_blobs" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kb_chunks_document_position_idx" ON "kb_chunks" USING btree ("document_id","position");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_chunks_organization_idx" ON "kb_chunks" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_chunks_collection_idx" ON "kb_chunks" USING btree ("collection_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_chunks_embedding_idx" ON "kb_chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_chunks_search_idx" ON "kb_chunks" USING gin ("search");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kb_collections_org_name_idx" ON "kb_collections" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_collections_credential_idx" ON "kb_collections" USING btree ("embedding_credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kb_documents_source_uri_idx" ON "kb_documents" USING btree ("source_id","uri");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_documents_organization_idx" ON "kb_documents" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_documents_collection_idx" ON "kb_documents" USING btree ("collection_id","updated_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_documents_blob_idx" ON "kb_documents" USING btree ("blob_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_sources_organization_idx" ON "kb_sources" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kb_sources_collection_idx" ON "kb_sources" USING btree ("collection_id");