-- Archive reason for organization projects (CAN-3413, slice of CAN-3387).
--
-- The scheduled GitHub refresh archives a seeded project whose repository the
-- organization's GitHub App can no longer access, and records
-- `REPOSITORY_ACCESS_LOST` so the next refresh can restore it once access
-- returns. NULL means an administrator archived the project, or it is not
-- archived; the refresh never restores those. A nullable column with no
-- default is a catalog-only change in PostgreSQL, so every existing row reads
-- as NULL without a backfill or table rewrite.
--
-- `tracked_workspaces` is not published to `datastream_publication`: like the
-- rest of the catalog created by 20260910020000_add_tracked_workspace_catalog,
-- it is live catalog state with no analytics consumer. No manual publication
-- migration or external Datastream configuration change is required.
--
-- Rollback: dropping the column and the enum loses only the marker. Projects
-- the refresh archived stay archived, and an administrator can restore them.

-- CreateEnum
CREATE TYPE "TrackedWorkspaceArchiveReason" AS ENUM ('REPOSITORY_ACCESS_LOST');

-- AlterTable
ALTER TABLE "tracked_workspaces" ADD COLUMN     "archive_reason" "TrackedWorkspaceArchiveReason";
