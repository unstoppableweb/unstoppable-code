-- A singleton catalog hash lets request handling validate plugin projections
-- with one bounded row read instead of loading every linked SKILL.md body.
CREATE TABLE "curated_plugin_projection_catalog_state" (
  "id" INTEGER NOT NULL,
  "catalog_hash" VARCHAR(64),
  "catalog_generation" BIGINT NOT NULL DEFAULT 0,
  "catalog_snapshot" TEXT NOT NULL,
  "publisher_xid" BIGINT NOT NULL,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "curated_plugin_projection_catalog_state_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "curated_plugin_projection_catalog_state_singleton" CHECK ("id" = 1),
  CONSTRAINT "curated_plugin_projection_catalog_state_hash_format" CHECK (
    "catalog_hash" IS NULL OR "catalog_hash" ~ '^[0-9a-f]{64}$'
  )
);

-- Sequence increments are non-transactional and never lock the singleton row.
-- That property is deliberate: old application writers may mutate catalog
-- inputs before taking the new advisory lock, so trigger-side row locks would
-- invert the current writer lock order and deadlock during rolling deploys.
CREATE SEQUENCE "curated_plugin_projection_catalog_generation_seq"
MINVALUE 0 START WITH 0;

-- Initialize the allocator deterministically. Invalidations become effective
-- through the transactional journal below, not through sequence gaps, so a
-- writer rollback cannot strand the published singleton behind nextval().
SELECT setval(
  'curated_plugin_projection_catalog_generation_seq'::regclass,
  0,
  TRUE
);

CREATE TABLE "curated_plugin_projection_catalog_invalidations" (
  "generation" BIGINT NOT NULL,
  "writer_xid" BIGINT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "curated_plugin_projection_catalog_invalidations_pkey"
    PRIMARY KEY ("generation")
);

CREATE INDEX "curated_plugin_projection_catalog_invalidations_writer_xid_idx"
ON "curated_plugin_projection_catalog_invalidations"("writer_xid");

INSERT INTO "curated_plugin_projection_catalog_state" (
  "id",
  "catalog_hash",
  "catalog_snapshot",
  "publisher_xid"
)
VALUES (
  1,
  NULL,
  pg_current_snapshot()::TEXT,
  pg_current_xact_id()::TEXT::BIGINT
);

-- Old application pods do not know how to refresh the singleton. Invalidate
-- it whenever a projection-catalog input changes so mixed-version deployments
-- degrade safely until a current writer/backfill rebuilds the full catalog.
CREATE OR REPLACE FUNCTION clear_curated_plugin_projection_catalog_state()
RETURNS VOID AS $$
DECLARE
  next_generation BIGINT;
BEGIN
  SELECT nextval('curated_plugin_projection_catalog_generation_seq')
  INTO next_generation;
  INSERT INTO "curated_plugin_projection_catalog_invalidations" (
    "generation",
    "writer_xid"
  )
  VALUES (
    next_generation,
    pg_current_xact_id()::TEXT::BIGINT
  );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION invalidate_curated_plugin_projection_catalog_state()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM clear_curated_plugin_projection_catalog_state();
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION curated_plugin_is_projection_visible("plugin_id" INTEGER)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "curated_plugins" AS plugin
    JOIN "curated_plugin_brands" AS brand_link
      ON brand_link."curated_plugin_id" = plugin."id"
    WHERE plugin."id" = "plugin_id"
      AND (
        brand_link."active" = TRUE
        OR (brand_link."active" IS NULL AND plugin."active" = TRUE)
      )
  );
$$ LANGUAGE SQL STABLE;

CREATE OR REPLACE FUNCTION curated_plugin_brand_change_invalidates_projection_catalog()
RETURNS TRIGGER AS $$
DECLARE
  old_visible BOOLEAN := FALSE;
  new_visible BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD."curated_plugin_id" IS NOT DISTINCT FROM NEW."curated_plugin_id"
     AND OLD."brand_id" IS NOT DISTINCT FROM NEW."brand_id"
     AND OLD."active" IS NOT DISTINCT FROM NEW."active" THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    SELECT COALESCE(OLD."active", plugin."active")
    INTO old_visible
    FROM "curated_plugins" AS plugin
    WHERE plugin."id" = OLD."curated_plugin_id";
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT COALESCE(NEW."active", plugin."active")
    INTO new_visible
    FROM "curated_plugins" AS plugin
    WHERE plugin."id" = NEW."curated_plugin_id";
  END IF;
  IF COALESCE(old_visible, FALSE) OR COALESCE(new_visible, FALSE) THEN
    PERFORM clear_curated_plugin_projection_catalog_state();
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION curated_plugin_skill_change_invalidates_projection_catalog()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD."curated_plugin_id" IS NOT DISTINCT FROM NEW."curated_plugin_id"
     AND OLD."curated_skill_id" IS NOT DISTINCT FROM NEW."curated_skill_id" THEN
    RETURN NULL;
  END IF;
  IF (TG_OP <> 'INSERT' AND curated_plugin_is_projection_visible(OLD."curated_plugin_id"))
     OR (TG_OP <> 'DELETE' AND curated_plugin_is_projection_visible(NEW."curated_plugin_id")) THEN
    PERFORM clear_curated_plugin_projection_catalog_state();
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION curated_skill_change_invalidates_projection_catalog()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."key" IS NOT DISTINCT FROM NEW."key"
     AND OLD."active" IS NOT DISTINCT FROM NEW."active"
     AND OLD."content_hash" IS NOT DISTINCT FROM NEW."content_hash" THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "curated_plugin_skills" AS link
    WHERE link."curated_skill_id" = NEW."id"
      AND curated_plugin_is_projection_visible(link."curated_plugin_id")
  ) THEN
    PERFORM clear_curated_plugin_projection_catalog_state();
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION curated_reference_file_change_invalidates_projection_catalog()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."content_hash" IS NOT DISTINCT FROM NEW."content_hash" THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM "curated_skill_files" AS skill_file
    JOIN "curated_plugin_skills" AS plugin_skill
      ON plugin_skill."curated_skill_id" = skill_file."curated_skill_id"
    WHERE skill_file."reference_file_id" = NEW."id"
      AND skill_file."path" = 'SKILL.md'
      AND curated_plugin_is_projection_visible(plugin_skill."curated_plugin_id")
  ) THEN
    PERFORM clear_curated_plugin_projection_catalog_state();
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "curated_plugins_delete_invalidate_projection_catalog"
AFTER DELETE ON "curated_plugins"
FOR EACH ROW
EXECUTE FUNCTION invalidate_curated_plugin_projection_catalog_state();

CREATE TRIGGER "curated_plugins_update_invalidate_projection_catalog"
AFTER UPDATE OF "key", "active" ON "curated_plugins"
FOR EACH ROW
WHEN (OLD."key" IS DISTINCT FROM NEW."key" OR OLD."active" IS DISTINCT FROM NEW."active")
EXECUTE FUNCTION invalidate_curated_plugin_projection_catalog_state();

CREATE TRIGGER "curated_plugin_brands_invalidate_projection_catalog"
AFTER INSERT OR UPDATE OR DELETE ON "curated_plugin_brands"
FOR EACH ROW
EXECUTE FUNCTION curated_plugin_brand_change_invalidates_projection_catalog();

CREATE TRIGGER "curated_plugin_skills_invalidate_projection_catalog"
AFTER INSERT OR UPDATE OR DELETE ON "curated_plugin_skills"
FOR EACH ROW
EXECUTE FUNCTION curated_plugin_skill_change_invalidates_projection_catalog();

CREATE TRIGGER "curated_skills_invalidate_projection_catalog"
AFTER UPDATE OF "key", "active", "content_hash" ON "curated_skills"
FOR EACH ROW
EXECUTE FUNCTION curated_skill_change_invalidates_projection_catalog();

CREATE TRIGGER "curated_reference_files_invalidate_projection_catalog"
AFTER UPDATE OF "content_hash" ON "curated_reference_files"
FOR EACH ROW
EXECUTE FUNCTION curated_reference_file_change_invalidates_projection_catalog();
