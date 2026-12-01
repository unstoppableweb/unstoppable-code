-- CAN-2830: durable per-device store for the desktop's synced capability
-- inventory (marketplaces, skills, MCP servers, collections, per-worktree
-- pipelines). The desktop pushes hash-diffed documents; the web portal reads
-- them instead of asking the paired desktop live over Remote Control.
--
-- PUBLICATION REVIEW (per CLAUDE.md / docs/web-datastream-publication-changes.md):
-- `desktop_inventory_documents` is a per-user cache of desktop state with no
-- analytics value, like the unpublished `portal_*` tables. It is deliberately
-- NOT added to datastream_publication, so no apps/web/manual-migrations change
-- or infrastructure update is required.

-- CreateTable
CREATE TABLE "desktop_inventory_documents" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "client_device_id" VARCHAR(256) NOT NULL,
    "client_name" VARCHAR(256),
    "kind" VARCHAR(32) NOT NULL,
    "scope_key" VARCHAR(256) NOT NULL DEFAULT '',
    "content_hash" VARCHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL,
    "synced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desktop_inventory_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "desktop_inventory_documents_external_id_key" ON "desktop_inventory_documents"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "desktop_inventory_documents_identity_key" ON "desktop_inventory_documents"("user_id", "client_device_id", "kind", "scope_key");

-- CreateIndex
CREATE INDEX "desktop_inventory_documents_user_synced_idx" ON "desktop_inventory_documents"("user_id", "synced_at");

-- AddForeignKey
ALTER TABLE "desktop_inventory_documents" ADD CONSTRAINT "desktop_inventory_documents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
