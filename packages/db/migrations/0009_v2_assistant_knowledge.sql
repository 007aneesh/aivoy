-- v2 M5b (docs/architecture/m5-plan.md): which knowledge the assistant draft
-- searches. A nullable column without a default, so no row is rewritten.
--
-- Rollback: ALTER TABLE assistants DROP COLUMN knowledge. Published versions
-- keep their own copy in assistant_versions.snapshot.
ALTER TABLE "assistants" ADD COLUMN "knowledge" jsonb;