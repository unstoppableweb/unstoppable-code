-- Persist the projection algorithm version so complete-but-stale plugin trees
-- are distinguishable from artifacts built by the current application.
ALTER TABLE "curated_plugins"
ADD COLUMN "capability_materializer_version" INTEGER,
ADD COLUMN "capability_projection_catalog_hash" VARCHAR(64);

-- Existing artifacts predate the versioned materializer. Keep them internally
-- consistent at version 0; current producers reject them until backfill writes
-- the current version.
UPDATE "curated_plugins"
SET "capability_materializer_version" = 0,
    "capability_projection_catalog_hash" = repeat('0', 64)
WHERE "claude_tree_manifest" IS NOT NULL
  AND "codex_tree_manifest" IS NOT NULL
  AND "member_inventory" IS NOT NULL
  AND "capability_revision_hash" IS NOT NULL;

ALTER TABLE "curated_plugins"
  DROP CONSTRAINT "curated_plugins_tree_metadata_all_or_none",
  ADD CONSTRAINT "curated_plugins_tree_metadata_all_or_none" CHECK (
    (
      "claude_tree_manifest" IS NULL
      AND "codex_tree_manifest" IS NULL
      AND "member_inventory" IS NULL
      AND "capability_revision_hash" IS NULL
      AND "capability_materializer_version" IS NULL
      AND "capability_projection_catalog_hash" IS NULL
    ) OR (
      "claude_tree_manifest" IS NOT NULL
      AND "codex_tree_manifest" IS NOT NULL
      AND "member_inventory" IS NOT NULL
      AND "capability_revision_hash" IS NOT NULL
      AND "capability_materializer_version" IS NOT NULL
      AND "capability_projection_catalog_hash" IS NOT NULL
    )
  ),
  ADD CONSTRAINT "curated_plugins_capability_materializer_version_nonnegative"
    CHECK (
      "capability_materializer_version" IS NULL
      OR "capability_materializer_version" >= 0
    ),
  ADD CONSTRAINT "curated_plugins_capability_projection_catalog_hash_format"
    CHECK (
      "capability_projection_catalog_hash" IS NULL
      OR "capability_projection_catalog_hash" ~ '^[0-9a-f]{64}$'
    );

-- Extend the rolling-deploy invalidation trigger: an old writer that changes
-- source projection inputs must clear the version together with the quartet.
CREATE OR REPLACE FUNCTION clear_stale_curated_plugin_capability_artifacts()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."content_hash" IS DISTINCT FROM OLD."content_hash"
     OR NEW."categories" IS DISTINCT FROM OLD."categories" THEN
    NEW."claude_tree_manifest" := NULL;
    NEW."codex_tree_manifest" := NULL;
    NEW."member_inventory" := NULL;
    NEW."capability_revision_hash" := NULL;
    NEW."capability_materializer_version" := NULL;
    NEW."capability_projection_catalog_hash" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
