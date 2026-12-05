-- The preset a saved AI gateway belongs to when its URL can't say so: an IBM
-- Bob gateway at a self-hosted or custom endpoint. Additive and nullable; null
-- keeps today's behavior, where the URL alone decides, so existing rows need
-- no backfill and old code never reads or writes it. Code that predates the
-- column keeps a stored kind when it changes the URL, so during a rollout or
-- after a rollback a gateway moved off a self-hosted Bob by old code stays
-- Bob until the next save from current code; clients set the kind only for a
-- Bob preset away from its default URL, so this needs a custom Bob first.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `organization_configs` is published whole-table, so the new non-secret
-- column replicates automatically. No manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "model_gateway_kind" VARCHAR(32);
