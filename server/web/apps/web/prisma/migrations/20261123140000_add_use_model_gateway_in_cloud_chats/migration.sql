-- Whether cloud chats use the Personal AI gateway (CAN-7657). Additive: one
-- column with a default of true, so existing gateways keep routing cloud chats
-- and old code never reads or writes it.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `organization_configs` is published whole-table, so the new non-secret
-- boolean replicates automatically. No manual-migrations or infrastructure
-- Datastream change is required.

-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "use_model_gateway_in_cloud_chats" BOOLEAN NOT NULL DEFAULT true;
