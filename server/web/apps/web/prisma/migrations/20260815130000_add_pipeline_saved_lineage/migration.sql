-- Add durable source/version lineage for private copies saved from public
-- pipeline shares. The nullable columns preserve existing pipelines.
--
-- Datastream: public.pipelines is published as a whole table, so no manual
-- publication migration is needed. External Datastream column configuration
-- still requires an infrastructure-side assessment before using these fields.

ALTER TABLE "pipelines"
ADD COLUMN "saved_from_pipeline_id" INTEGER,
ADD COLUMN "saved_from_content_hash" VARCHAR(64);

CREATE INDEX "pipelines_saved_from_pipeline_id_idx"
ON "pipelines"("saved_from_pipeline_id");

CREATE UNIQUE INDEX "pipelines_saved_copy_identity_key"
ON "pipelines"("owner_user_id", "saved_from_pipeline_id", "saved_from_content_hash");

ALTER TABLE "pipelines"
ADD CONSTRAINT "pipelines_saved_from_pipeline_id_fkey"
FOREIGN KEY ("saved_from_pipeline_id") REFERENCES "pipelines"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
