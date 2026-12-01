-- CAN-3983: store values derived from `raw_pipeline` at save time so list
-- reads no longer load and parse every row's YAML. Existing rows keep the
-- defaults until their next save; readers fall back to the YAML for them.
-- AlterTable
ALTER TABLE "pipelines" ADD COLUMN     "content_hash" VARCHAR(64),
ADD COLUMN     "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Only application code that knows about these columns keeps them current.
-- When an older deploy (during a rolling deploy, or after a rollback) rewrites
-- `raw_pipeline` without touching them, clear them so readers fall back to the
-- YAML instead of trusting a stale hash or stale scopes.
CREATE FUNCTION clear_stale_pipeline_derived_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.raw_pipeline IS DISTINCT FROM OLD.raw_pipeline
     AND NEW.content_hash IS NOT DISTINCT FROM OLD.content_hash THEN
    NEW.content_hash := NULL;
    NEW.scopes := ARRAY[]::TEXT[];
  END IF;
  RETURN NEW;
END;
$$;

-- `UPDATE OF raw_pipeline` fires only when the statement sets the column, so
-- metadata-only updates skip comparing the YAML.
CREATE TRIGGER pipelines_clear_stale_derived_fields BEFORE UPDATE OF raw_pipeline ON "pipelines"
  FOR EACH ROW EXECUTE FUNCTION clear_stale_pipeline_derived_fields();
