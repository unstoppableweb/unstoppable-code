ALTER TABLE "cloud_chats" ADD COLUMN "synced_capability_bundle_digest" VARCHAR(64);
ALTER TABLE "curated_plugins" ADD COLUMN "catalog_projection" JSONB;
ALTER TABLE "marketplace_plugins" ADD COLUMN "catalog_projection" JSONB;
