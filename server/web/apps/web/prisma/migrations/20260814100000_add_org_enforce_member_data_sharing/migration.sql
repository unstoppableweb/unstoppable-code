-- ---------------------------------------------------------------------------
-- Org "Data sharing": master enforcement switch + three-state scope columns.
--
-- Adds `enforce_member_data_sharing` (the master switch) and the fourth scope
-- `enforce_sync_summaries`, and converts the three existing scope columns from
-- NOT NULL DEFAULT false to nullable three-state:
--   true  = REQUIRED, false = PROHIBITED, NULL = unset (member's choice).
--
-- Behavior-preserving by construction:
--   * legacy `false` meant "not required", never "prohibited", so it becomes
--     NULL rather than a prohibition;
--   * summaries ride on metadata today, so they inherit its migrated value;
--   * any org that was already enforcing a scope keeps enforcing, because the
--     new master flag's `false` default would otherwise switch it off on deploy.
--
-- Datastream: `organization_configs` is published WITHOUT an explicit column
-- list, so the two added columns need no publication membership migration. The
-- DROP NOT NULL is a constraint change on a published table — see
-- docs/web-datastream-publication-changes.md.
--
-- Rollback: UPDATE "organization_configs" SET "enforce_member_data_sharing" = false;
-- ---------------------------------------------------------------------------
ALTER TABLE "organization_configs"
  ADD COLUMN "enforce_member_data_sharing" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "enforce_sync_summaries" BOOLEAN,
  ALTER COLUMN "enforce_sync_transcripts" DROP NOT NULL,
  ALTER COLUMN "enforce_sync_transcripts" DROP DEFAULT,
  ALTER COLUMN "enforce_sync_plans" DROP NOT NULL,
  ALTER COLUMN "enforce_sync_plans" DROP DEFAULT,
  ALTER COLUMN "enforce_sync_metadata" DROP NOT NULL,
  ALTER COLUMN "enforce_sync_metadata" DROP DEFAULT;

-- Legacy `false` meant "member's choice", not "prohibited". Preserve that.
UPDATE "organization_configs" SET "enforce_sync_transcripts" = NULL WHERE "enforce_sync_transcripts" = false;
UPDATE "organization_configs" SET "enforce_sync_plans"       = NULL WHERE "enforce_sync_plans"       = false;
UPDATE "organization_configs" SET "enforce_sync_metadata"    = NULL WHERE "enforce_sync_metadata"    = false;

-- Summaries ride on metadata today, so inherit its (already migrated) value.
UPDATE "organization_configs" SET "enforce_sync_summaries" = "enforce_sync_metadata";

-- Orgs already enforcing keep enforcing; without this the new master flag's
-- false default silently switches their enforcement off on deploy.
UPDATE "organization_configs"
SET "enforce_member_data_sharing" = true
WHERE "enforce_sync_transcripts" IS TRUE
   OR "enforce_sync_plans" IS TRUE
   OR "enforce_sync_metadata" IS TRUE;
