-- CAN-3458: record the owning context of a cloud workspace.
--
-- NULL means Personal. There is deliberately no backfill: every existing cloud
-- workspace predates owners and stays Personal, which only narrows what its
-- chats can see and where they can be shared.
--
-- Rollback: dropping the column restores the previous behavior (capability
-- lanes union every organization the user belongs to).
--
-- `cloud_workspaces` is absent from the Datastream publication (see
-- `apps/web/manual-migrations/`), so this column requires no publication
-- migration or infrastructure change.

-- AlterTable
ALTER TABLE "cloud_workspaces" ADD COLUMN "owner_organization_id" INTEGER;

-- CreateIndex
CREATE INDEX "cloud_workspaces_owner_organization_id_idx" ON "cloud_workspaces"("owner_organization_id");

-- AddForeignKey
ALTER TABLE "cloud_workspaces" ADD CONSTRAINT "cloud_workspaces_owner_organization_id_fkey" FOREIGN KEY ("owner_organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
