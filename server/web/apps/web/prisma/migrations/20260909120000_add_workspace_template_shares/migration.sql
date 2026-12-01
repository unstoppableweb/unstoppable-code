-- CreateTable
CREATE TABLE "workspace_template_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "pinned_document" JSONB NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(256) NOT NULL,
    "pinned_description" TEXT NOT NULL DEFAULT '',
    "created_by_user_id" INTEGER NOT NULL,
    "source_cloud_workspace_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "workspace_template_shares_pkey" PRIMARY KEY ("id")
);

-- AlterTable
-- `cloud_workspaces` is absent from the Datastream publication, so these
-- operational lineage columns require no publication migration.
ALTER TABLE "cloud_workspaces"
ADD COLUMN "installed_from_template_share_id" INTEGER,
ADD COLUMN "installed_from_template_content_hash" VARCHAR(64),
ADD COLUMN "installed_from_template_claim_token" UUID,
ADD COLUMN "installed_from_template_claimed_at" TIMESTAMP(3),
ADD COLUMN "shared_template_external_id" UUID,
ADD COLUMN "shared_template_content_hash" VARCHAR(64);

-- AlterEnum
ALTER TYPE "ShareEventEntityType" ADD VALUE 'WORKSPACE_TEMPLATE';

-- CreateIndex
CREATE UNIQUE INDEX "workspace_template_shares_external_id_key" ON "workspace_template_shares"("external_id");

-- CreateIndex
CREATE INDEX "workspace_template_shares_created_by_user_id_updated_at_idx" ON "workspace_template_shares"("created_by_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "workspace_template_shares_source_cloud_workspace_id_idx" ON "workspace_template_shares"("source_cloud_workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workspaces_account_id_installed_from_template_share_id_key" ON "cloud_workspaces"("account_id", "installed_from_template_share_id");

-- AddForeignKey
ALTER TABLE "workspace_template_shares" ADD CONSTRAINT "workspace_template_shares_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_template_shares" ADD CONSTRAINT "workspace_template_shares_source_cloud_workspace_id_fkey" FOREIGN KEY ("source_cloud_workspace_id") REFERENCES "cloud_workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_workspaces" ADD CONSTRAINT "cloud_workspaces_installed_from_template_share_id_fkey" FOREIGN KEY ("installed_from_template_share_id") REFERENCES "workspace_template_shares"("id") ON DELETE SET NULL ON UPDATE CASCADE;
