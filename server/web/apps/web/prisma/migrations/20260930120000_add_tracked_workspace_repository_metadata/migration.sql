-- GitHub repository metadata and the member refresh throttle for organization
-- projects (CAN-3489).
--
-- `tracked_workspace_repositories` gains the description, visibility, and
-- last-push time GitHub lists for each repository, copied by the seeding pass
-- (on GitHub link, the scheduled refresh, an admin refresh, and a member
-- opening the desktop Add project dialog). The columns are nullable with no
-- default, a catalog-only change in PostgreSQL, so every existing row reads as
-- NULL ("not read yet") without a backfill or table rewrite; the next refresh
-- of each organization fills them.
--
-- `tracked_workspace_repository_refreshes` holds one row per organization
-- (numeric `id` key, unique `organization_id` foreign key, standard
-- timestamps): the start and outcome of the latest member-triggered refresh.
-- A refresh claims the row only when the previous one started at least a
-- minute ago, or failed and finished at least 10 seconds ago, so all web
-- replicas together call GitHub at most once a minute per organization after
-- a success and retry soon after a failure.
--
-- Neither table is published to `datastream_publication`: like the rest of the
-- catalog created by 20260910020000_add_tracked_workspace_catalog, these rows
-- are live catalog and operational state with no analytics consumer. No manual
-- publication migration or external Datastream configuration change is
-- required.
--
-- Rollback: both additions are new, optional data. Dropping the table, the
-- columns, and the enum loses only display metadata and the throttle; the
-- desktop dialog then shows rows without them.

-- CreateEnum
CREATE TYPE "TrackedWorkspaceRepositoryVisibility" AS ENUM ('PUBLIC', 'PRIVATE', 'INTERNAL');

-- AlterTable
ALTER TABLE "tracked_workspace_repositories" ADD COLUMN     "description" VARCHAR(1024),
ADD COLUMN     "provider_updated_at" TIMESTAMP(3),
ADD COLUMN     "visibility" "TrackedWorkspaceRepositoryVisibility";

-- CreateTable
CREATE TABLE "tracked_workspace_repository_refreshes" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),
    "succeeded" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_repository_refreshes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_repository_refreshes_organization_id_key" ON "tracked_workspace_repository_refreshes"("organization_id");

-- AddForeignKey
ALTER TABLE "tracked_workspace_repository_refreshes" ADD CONSTRAINT "tracked_workspace_repository_refreshes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
