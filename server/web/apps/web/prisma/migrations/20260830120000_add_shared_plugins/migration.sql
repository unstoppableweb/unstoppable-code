ALTER TYPE "ShareEventEntityType" ADD VALUE 'PLUGIN';

CREATE TABLE "shared_plugins" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_user_id" INTEGER NOT NULL,
    "ref_key" TEXT NOT NULL,
    "ref" JSONB NOT NULL,
    "name" VARCHAR(256) NOT NULL,
    "description" TEXT,
    "marketplace_origin" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_plugins_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "shared_plugin_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "shared_plugin_id" INTEGER NOT NULL,
    "pinned_ref" JSONB NOT NULL,
    "pinned_ref_key" TEXT NOT NULL,
    "pinned_name" VARCHAR(256) NOT NULL,
    "pinned_description" TEXT,
    "pinned_marketplace_origin" TEXT NOT NULL,
    "published_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_plugin_public_shares_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "share_events" ADD COLUMN "shared_plugin_id" INTEGER;

CREATE UNIQUE INDEX "shared_plugins_external_id_key" ON "shared_plugins"("external_id");
CREATE UNIQUE INDEX "shared_plugins_owner_user_id_ref_key_key" ON "shared_plugins"("owner_user_id", "ref_key");
CREATE INDEX "shared_plugins_updated_at_external_id_idx" ON "shared_plugins"("updated_at", "external_id");
CREATE UNIQUE INDEX "shared_plugin_public_shares_external_id_key" ON "shared_plugin_public_shares"("external_id");
CREATE UNIQUE INDEX "shared_plugin_public_shares_shared_plugin_id_key" ON "shared_plugin_public_shares"("shared_plugin_id");
CREATE INDEX "shared_plugin_public_shares_published_by_user_id_idx" ON "shared_plugin_public_shares"("published_by_user_id");
CREATE INDEX "share_events_shared_plugin_id_idx" ON "share_events"("shared_plugin_id");

ALTER TABLE "shared_plugins" ADD CONSTRAINT "shared_plugins_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plugin_public_shares" ADD CONSTRAINT "shared_plugin_public_shares_shared_plugin_id_fkey" FOREIGN KEY ("shared_plugin_id") REFERENCES "shared_plugins"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plugin_public_shares" ADD CONSTRAINT "shared_plugin_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_shared_plugin_id_fkey" FOREIGN KEY ("shared_plugin_id") REFERENCES "shared_plugins"("id") ON DELETE SET NULL ON UPDATE CASCADE;
