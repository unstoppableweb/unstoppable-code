-- CAN-10044 rule L2: a shared plugin's reviewed ref (the commit the sharer
-- reviewed), stored beside its ref. Additive: two nullable columns; existing
-- rows and readers are unchanged.
ALTER TABLE "shared_plugins" ADD COLUMN "reviewed_ref" JSONB;

ALTER TABLE "shared_plugin_public_shares" ADD COLUMN "pinned_reviewed_ref" JSONB;
