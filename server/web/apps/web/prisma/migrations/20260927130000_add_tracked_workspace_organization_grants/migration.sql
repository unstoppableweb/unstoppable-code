-- Organization-wide ("everyone") grant for organization projects (CAN-3411,
-- slice of CAN-3387).
--
-- One optional row per organization-owned definition meaning "every current
-- member of the owning organization". It stores no member list: the service
-- evaluates it against live `organization_users` membership at access time,
-- so a member who joins later is covered and a member who leaves is not.
-- The (tracked_workspace_id, organization_id) composite foreign key references
-- tracked_workspaces(id, owner_organization_id), exactly like the user and team
-- grant tables, so the row can never attach to a Personal definition (its
-- owner_organization_id is NULL) or name a foreign organization.
--
-- Not published to `datastream_publication`: like the user and team grant
-- tables created by 20260910020000_add_tracked_workspace_catalog, this is live
-- access-control state, and analytics must never keep a stale grant copy after
-- a revocation. No manual publication migration or external Datastream
-- configuration change is required.
--
-- Rollback: dropping the table removes every everyone grant, which returns each
-- project to its explicit user and team grants only.

-- CreateTable
CREATE TABLE "tracked_workspace_organization_grants" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "tracked_workspace_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "granted_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracked_workspace_organization_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_organization_grants_external_id_key" ON "tracked_workspace_organization_grants"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tracked_workspace_organization_grants_tracked_workspace_id_key" ON "tracked_workspace_organization_grants"("tracked_workspace_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_organization_grants_organization_id_idx" ON "tracked_workspace_organization_grants"("organization_id");

-- CreateIndex
CREATE INDEX "tracked_workspace_organization_grants_granted_by_user_id_idx" ON "tracked_workspace_organization_grants"("granted_by_user_id");

-- AddForeignKey
ALTER TABLE "tracked_workspace_organization_grants" ADD CONSTRAINT "tracked_workspace_organization_grants_tracked_workspace_id_fkey" FOREIGN KEY ("tracked_workspace_id", "organization_id") REFERENCES "tracked_workspaces"("id", "owner_organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tracked_workspace_organization_grants" ADD CONSTRAINT "tracked_workspace_organization_grants_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
