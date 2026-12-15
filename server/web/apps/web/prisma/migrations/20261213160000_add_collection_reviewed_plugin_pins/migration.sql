-- CAN-10044 rules C3/C5: the GitHub plugin commits a Collection's sharer
-- reviewed, stored beside the raw document with the content hash they were
-- reviewed for. Additive: two nullable columns; existing rows and readers are
-- unchanged.
ALTER TABLE "skill_collections" ADD COLUMN "reviewed_plugin_pins" JSONB;

ALTER TABLE "skill_collection_public_shares" ADD COLUMN "pinned_reviewed_plugin_pins" JSONB;
