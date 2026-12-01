-- REG-3042: a cloud chat's capability bundles are built against one catalog
-- brand, the chat's own, rather than the brand of whoever sends a turn.
--
-- `cloud_chats.catalog_brand_id` names the brand whose catalog the chat's
-- bundles resolve against and sign into each proxied MCP server's brand claim.
-- The service sets it at create from the creating owner's request, copies it
-- on fork, and backfills it on the owner's own turn or capability save while
-- it is NULL. A shared chat's recipient never sets it.
--
-- No backfill. Existing chats keep NULL until their owner's next turn or save;
-- deriving it here would guess a brand the owner never chose for the chat.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `cloud_chats` is in neither `init` nor any dated `_add_` publication
-- migration, so this additive operational column needs no manual publication
-- migration and no external Datastream configuration change.
--
-- Rollback: the column is new and optional. Dropping it only makes every chat
-- fall back to its owner's request brand again.

-- AlterTable
ALTER TABLE "cloud_chats" ADD COLUMN     "catalog_brand_id" INTEGER;

-- CreateIndex
CREATE INDEX "cloud_chats_catalog_brand_id_idx" ON "cloud_chats"("catalog_brand_id");

-- AddForeignKey
ALTER TABLE "cloud_chats" ADD CONSTRAINT "cloud_chats_catalog_brand_id_fkey" FOREIGN KEY ("catalog_brand_id") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;
