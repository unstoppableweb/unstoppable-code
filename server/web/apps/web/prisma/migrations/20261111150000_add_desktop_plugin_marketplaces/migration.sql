-- CAN-6176 D13: a desktop's private marketplace of uploaded plugins, removed
-- with the desktop key that uploaded them.
ALTER TABLE "plugin_marketplaces" ADD COLUMN "host_api_key_id" INTEGER;

CREATE INDEX "plugin_marketplaces_host_api_key_id_idx" ON "plugin_marketplaces"("host_api_key_id");

ALTER TABLE "plugin_marketplaces" ADD CONSTRAINT "plugin_marketplaces_host_api_key_id_fkey" FOREIGN KEY ("host_api_key_id") REFERENCES "user_api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The desktop marketplace each uploaded plugin came from (NULL when synced).
ALTER TABLE "marketplace_plugins" ADD COLUMN "desktop_source_id" VARCHAR(256),
ADD COLUMN "desktop_source_label" VARCHAR(128);
