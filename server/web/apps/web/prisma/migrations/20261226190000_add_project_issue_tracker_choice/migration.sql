-- AlterTable
ALTER TABLE "organization_capability_defaults" ADD COLUMN "issue_tracker" JSONB;

-- AlterTable
ALTER TABLE "tracked_workspaces" ADD COLUMN "capability_issue_tracker" JSONB;
