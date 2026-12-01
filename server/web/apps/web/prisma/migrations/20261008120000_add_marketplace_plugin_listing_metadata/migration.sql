-- Optional public listing metadata, deliberately excluded from runtime hashes.
-- PUBLICATION REVIEW: marketplace_plugins is whole-table published by
-- 20260826_add_plugin_marketplaces_to_datastream_publication. Columns replicate
-- automatically; no publication migration or infrastructure change is needed.
-- No backfill: metadata remains absent until an operator confirms a re-sync.
-- Deploy schema before application code. Roll back application code before any
-- column removal; old schema cannot support the new application's SELECTs.
ALTER TABLE "marketplace_plugins"
  ADD COLUMN "homepage" VARCHAR(2048),
  ADD COLUMN "logo_url" VARCHAR(2048),
  ADD COLUMN "logo_path" VARCHAR(512),
  ADD COLUMN "author_name" VARCHAR(128),
  ADD COLUMN "readme" TEXT,
  ADD COLUMN "readme_truncated" BOOLEAN NOT NULL DEFAULT false;
