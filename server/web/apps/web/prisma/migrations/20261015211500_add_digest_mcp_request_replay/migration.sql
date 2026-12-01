-- Add durable request-key receipts to digest rows. The object contains only
-- SHA-256 key/argument hashes and the stable tool result; plaintext keys are
-- never stored. Apply through the normal Prisma migration path.
--
-- `digests` is explicitly published by
-- apps/web/manual-migrations/20260824_add_digest_billing_columns_to_datastream_publication/migration.sql.
-- This operational replay map is intentionally omitted from that explicit
-- publication list. It is not analytics data, so this schema-only addition
-- needs no manual Datastream publication migration or external column change.
ALTER TABLE "digests"
  ADD COLUMN "mcp_request_receipts" JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX "digests_mcp_request_receipts_gin_idx"
  ON "digests" USING GIN ("mcp_request_receipts" jsonb_ops);
