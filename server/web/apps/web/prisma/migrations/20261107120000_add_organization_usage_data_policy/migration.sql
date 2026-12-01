-- Organization member usage-data policy (privacy usage-data controls).
--
-- `organization_configs` is published whole-table to Datastream, so these
-- non-secret columns are covered automatically and need no manual publication
-- migration (precedent: 20261016090000_add_organization_external_agent_policy).
-- Each defaults to false, the effective value of a missing row, so adding them
-- changes nothing.
-- AlterTable
ALTER TABLE "organization_configs" ADD COLUMN     "prohibit_member_product_analytics" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "prohibit_member_error_reports" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "prohibit_member_session_replay" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "prohibit_member_active_use_signal" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "prohibit_member_feature_flag_identity" BOOLEAN NOT NULL DEFAULT false;
