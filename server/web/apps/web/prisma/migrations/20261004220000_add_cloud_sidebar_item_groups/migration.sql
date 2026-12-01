-- Operational cloud tables are not in datastream_publication (init and dated declarations rechecked).
ALTER TABLE "cloud_workspaces"
  ADD COLUMN "item_groups" JSONB,
  ADD COLUMN "item_groups_revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "cloud_chats"
  ADD COLUMN "pending_sidebar_item_group_id" VARCHAR(80);
