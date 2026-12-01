-- Seeded marker and admin-hidden repositories for organization projects
-- (CAN-3410, slice of CAN-3387). Storage only: nothing seeds or reads these
-- yet.
--
-- `tracked_workspaces.source` defaults to MANUAL, so every existing row reads
-- as hand-made without a backfill (a constant default is a catalog-only change
-- in PostgreSQL 11+, not a table rewrite). `tracked_workspace_hidden_repositories`
-- is an organization's list of repositories an administrator hid from GitHub
-- App seeding, keyed by (organization, provider, provider repository id).
--
-- Neither table is published to `datastream_publication`: like the rest of the
-- catalog created by 20260910020000_add_tracked_workspace_catalog, these rows
-- are live catalog state with no analytics consumer. No manual publication
-- migration or external Datastream configuration change is required.
--
-- Rollback: both additions are new, optional data. Dropping the table, the
-- column, and the enum loses only the seeded marker and the hidden list.

-- CreateEnum
CREATE TYPE "TrackedWorkspaceSource" AS ENUM ('MANUAL', 'SEEDED');

-- AlterTable
ALTER TABLE "tracked_workspaces" ADD COLUMN     "source" "TrackedWorkspaceSource" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "tracked_workspace_hidden_repositories" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "provider" "TrackedWorkspaceRepositoryProvider" NOT NULL,
    "provider_repo_id" VARCHAR(64) NOT NULL,
    "owner_login" VARCHAR(255),
    "repo_name" VARCHAR(255),
    "hidden_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_hidden_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_hidden_repositories_external_id_key" ON "tracked_workspace_hidden_repositories"("external_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_hidden_repositories_hidden_by_user_id_idx" ON "tracked_workspace_hidden_repositories"("hidden_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_hidden_repositories_organization_id_provi_key" ON "tracked_workspace_hidden_repositories"("organization_id", "provider", "provider_repo_id");

-- AddForeignKey
ALTER TABLE "tracked_workspace_hidden_repositories" ADD CONSTRAINT "tracked_workspace_hidden_repositories_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_hidden_repositories" ADD CONSTRAINT "tracked_workspace_hidden_repositories_hidden_by_user_id_fkey" FOREIGN KEY ("hidden_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
