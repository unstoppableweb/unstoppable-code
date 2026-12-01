-- REG-2838: content-addressed plugin-tree storage for cloud capability bundles.
--
-- PUBLICATION REVIEW (CLAUDE.md and
-- docs/web-datastream-publication-changes.md):
-- - `capability_blobs` is intentionally not published. It is bulk binary,
--   immutable runtime transport data rather than an analytics product table;
--   publishing it would duplicate opaque file bodies into the warehouse.
--   No manual publication migration or infrastructure table configuration is
--   required unless that analytics decision changes.
-- - `curated_plugins` is already a whole-table publication member via
--   20260805_add_curated_plugins_to_datastream_publication, so its three new
--   JSON columns are picked up automatically. No manual publication migration
--   is required; the Datastream destination schema/config must accept the new
--   columns before deployment.

CREATE TABLE "capability_blobs" (
    "id" SERIAL NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "content" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "capability_blobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "capability_blobs_sha256_format"
      CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "capability_blobs_size_matches_content"
      CHECK (octet_length("content") = "size"),
    CONSTRAINT "capability_blobs_core_upload_size"
      CHECK ("size" >= 0 AND "size" <= 4194304)
);

CREATE UNIQUE INDEX "capability_blobs_sha256_key"
ON "capability_blobs"("sha256");

ALTER TABLE "curated_plugins"
  ADD COLUMN "claude_tree_manifest" JSONB,
  ADD COLUMN "codex_tree_manifest" JSONB,
  ADD COLUMN "member_inventory" JSONB,
  ADD CONSTRAINT "curated_plugins_tree_metadata_all_or_none" CHECK (
    (
      "claude_tree_manifest" IS NULL
      AND "codex_tree_manifest" IS NULL
      AND "member_inventory" IS NULL
    ) OR (
      "claude_tree_manifest" IS NOT NULL
      AND "codex_tree_manifest" IS NOT NULL
      AND "member_inventory" IS NOT NULL
    )
  );
