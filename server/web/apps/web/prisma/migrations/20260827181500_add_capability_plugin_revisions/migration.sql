-- REG-2838: immutable member inventories for materialized plugin revisions.
--
-- PUBLICATION REVIEW (CLAUDE.md and
-- docs/web-datastream-publication-changes.md):
-- - `capability_plugin_revisions` is intentionally not published. It is an
--   immutable runtime lookup keyed by capability content hash, not an
--   analytics product table. No manual publication migration or Datastream
--   infrastructure change is required unless that decision changes.
-- - `curated_plugins` is already a whole-table publication member, so the new
--   `capability_revision_hash` column is picked up automatically. The
--   Datastream destination schema/config must accept it before deployment.

CREATE TABLE "capability_plugin_revisions" (
    "id" SERIAL NOT NULL,
    "revision_hash" VARCHAR(64) NOT NULL,
    "plugin_key" VARCHAR(64) NOT NULL,
    "member_inventory" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "capability_plugin_revisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "capability_plugin_revisions_hash_format"
      CHECK (revision_hash ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "capability_plugin_revisions_revision_hash_key"
ON "capability_plugin_revisions"("revision_hash");

CREATE INDEX "capability_plugin_revisions_plugin_key_created_at_idx"
ON "capability_plugin_revisions"("plugin_key", "created_at");

ALTER TABLE "curated_plugins"
  ADD COLUMN "capability_revision_hash" VARCHAR(64);

-- Existing bundles pin the source content hash. Preserve their current
-- persisted member inventory under that historical address before future
-- materializations begin using an artifact-specific revision hash.
INSERT INTO "capability_plugin_revisions" (
  "revision_hash",
  "plugin_key",
  "member_inventory"
)
SELECT "content_hash", "key", "member_inventory"
FROM "curated_plugins"
WHERE "claude_tree_manifest" IS NOT NULL
  AND "codex_tree_manifest" IS NOT NULL
  AND "member_inventory" IS NOT NULL
ON CONFLICT ("revision_hash") DO NOTHING;

UPDATE "curated_plugins"
SET "capability_revision_hash" = "content_hash"
WHERE "claude_tree_manifest" IS NOT NULL
  AND "codex_tree_manifest" IS NOT NULL
  AND "member_inventory" IS NOT NULL;

ALTER TABLE "curated_plugins"
  DROP CONSTRAINT "curated_plugins_tree_metadata_all_or_none",
  ADD CONSTRAINT "curated_plugins_tree_metadata_all_or_none" CHECK (
    (
      "claude_tree_manifest" IS NULL
      AND "codex_tree_manifest" IS NULL
      AND "member_inventory" IS NULL
      AND "capability_revision_hash" IS NULL
    ) OR (
      "claude_tree_manifest" IS NOT NULL
      AND "codex_tree_manifest" IS NOT NULL
      AND "member_inventory" IS NOT NULL
      AND "capability_revision_hash" IS NOT NULL
    )
  ),
  ADD CONSTRAINT "curated_plugins_capability_revision_hash_format" CHECK (
    "capability_revision_hash" IS NULL
    OR "capability_revision_hash" ~ '^[0-9a-f]{64}$'
  );

-- Rolling-deploy safety: a pre-REG-2838 writer knows only `content_hash` and
-- cannot refresh the artifact quartet. Clear the quartet whenever any writer
-- advances the source hash or changes categories (which legacy hashes omitted)
-- so new pods take the degraded inline-skill fallback instead of executing
-- stale plugin files. Current writers rematerialize the quartet later in the
-- same transaction.
CREATE FUNCTION clear_stale_curated_plugin_capability_artifacts()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."content_hash" IS DISTINCT FROM OLD."content_hash"
     OR NEW."categories" IS DISTINCT FROM OLD."categories" THEN
    NEW."claude_tree_manifest" := NULL;
    NEW."codex_tree_manifest" := NULL;
    NEW."member_inventory" := NULL;
    NEW."capability_revision_hash" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "curated_plugins_clear_stale_capability_artifacts"
BEFORE UPDATE OF "content_hash", "categories" ON "curated_plugins"
FOR EACH ROW
EXECUTE FUNCTION clear_stale_curated_plugin_capability_artifacts();
