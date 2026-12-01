-- Extend the existing privacy-safe share event ledger to pipelines. The table
-- is intentionally absent from datastream_publication, so this additive column
-- and enum value require no manual publication or external Datastream change.

ALTER TYPE "ShareEventEntityType" ADD VALUE 'PIPELINE';

ALTER TABLE "share_events"
ADD COLUMN "pipeline_id" INTEGER;

CREATE INDEX "share_events_pipeline_id_idx"
ON "share_events"("pipeline_id");

ALTER TABLE "share_events"
ADD CONSTRAINT "share_events_pipeline_id_fkey"
FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
