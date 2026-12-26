-- Room for encrypted webhook signing secrets (docs/architecture/v2.md, section 18).
-- Nullable columns without defaults, so no row is rewritten. This changes no
-- secret: the runtime encrypts readable ones once it starts, because a
-- migration has no master key.
--
-- Rollback: stop the runtime, run `aivoy secrets unseal-webhooks`, then drop
-- the three columns. Dropping them first loses every encrypted secret.
ALTER TABLE "organizations" ADD COLUMN "webhook_wrapped_key" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "webhook_key_provider" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "webhook_key_id" text;
