-- CAN-6317 (cloud pipelines CP-35): a cloud pipeline's data between runs, per
-- run owner and pipeline, as a reference to one archive in object storage. A
-- new operational table only; it is not published to Datastream.

CREATE TABLE "web_core_pipeline_data" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "owner_kind" VARCHAR(16) NOT NULL,
    "owner_id" VARCHAR(512) NOT NULL,
    "definition_source" VARCHAR(16) NOT NULL,
    "definition_id" VARCHAR(512) NOT NULL,
    "object_key" VARCHAR(1024) NOT NULL,
    "byte_size" BIGINT NOT NULL,
    "sha256" VARCHAR(71) NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "operation_id" UUID NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "reason" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_pipeline_data_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_core_pipeline_data_external_id_key" ON "web_core_pipeline_data"("external_id");

CREATE UNIQUE INDEX "web_core_pipeline_data_object_key_key" ON "web_core_pipeline_data"("object_key");

CREATE UNIQUE INDEX "web_core_pipeline_data_owner_pipeline_key" ON "web_core_pipeline_data"("owner_kind", "owner_id", "definition_source", "definition_id");
