-- Add the API-safe UUID identifier required by the MarketplacePlugin API.
-- Datastream decision: marketplace_plugins is published in whole-table mode by
-- 20260826_add_plugin_marketplaces_to_datastream_publication, so PostgreSQL
-- automatically includes this additive column and no manual publication
-- membership migration is required. The paired Datastream destination config
-- must include external_id before downstream consumers rely on it.

ALTER TABLE "marketplace_plugins"
ADD COLUMN "external_id" UUID NOT NULL DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX "marketplace_plugins_external_id_key"
ON "marketplace_plugins"("external_id");
