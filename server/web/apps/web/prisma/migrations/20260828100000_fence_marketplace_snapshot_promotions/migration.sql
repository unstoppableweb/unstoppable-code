-- A sync claims a monotonically increasing generation before network I/O.
-- Only the latest generation may promote a snapshot or record an error.
ALTER TABLE "plugin_marketplaces"
ADD COLUMN IF NOT EXISTS "sync_generation" INTEGER NOT NULL DEFAULT 0;

-- Rows promoted before revision identity v2 only hashed provider manifests.
-- Keep their immutable data for diagnosis, but fail closed until the next
-- bounded sync replaces the row with the full-state identity.
DELETE FROM "capability_plugin_revisions" AS revision
USING "marketplace_plugins" AS plugin
WHERE revision."revision_hash" = plugin."content_hash"
  AND revision."plugin_key" = plugin."plugin_key"
  AND plugin."sync_error" IS NULL;

UPDATE "marketplace_plugins"
SET
  "sync_error" = COALESCE(
    "sync_error",
    'Marketplace plugin requires resync for revision identity v2'
  ),
  "capability_materializer_version" = NULL
WHERE "sync_error" IS NULL;
