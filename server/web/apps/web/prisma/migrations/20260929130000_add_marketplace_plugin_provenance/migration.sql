-- Marketplace plugin provenance (CAN-3324): the GitHub tree URL of the plugin
-- root at the exact ingested commit, and the plugin manifest's declared
-- license, so Marketplace listings can link to their source.
--
-- public.marketplace_plugins is published whole-table by
-- 20260826_add_plugin_marketplaces_to_datastream_publication, so these
-- nullable columns replicate automatically and no manual publication
-- migration is required. Assess the external Datastream column selection for
-- the destination table before relying on them downstream.

-- AlterTable
ALTER TABLE "marketplace_plugins" ADD COLUMN     "license" VARCHAR(128),
ADD COLUMN     "source_url" VARCHAR(2048);
