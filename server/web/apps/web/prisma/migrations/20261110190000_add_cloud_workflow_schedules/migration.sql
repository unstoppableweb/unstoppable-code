-- CAN-6183 (plan CP-71): cloud workflow schedules. A workflow schedule whose
-- location is `cloud` is stored here and the desktop keeps a stub; snapshots
-- hold workflows that exist on one desktop only. New operational tables
-- only; nothing existing changes, and neither is published to Datastream.

-- CreateEnum
CREATE TYPE "CloudWorkflowScheduleWorkflowKind" AS ENUM ('DEFINITION', 'SNAPSHOT');

-- CreateTable
CREATE TABLE "cloud_workflow_snapshots" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "pin_key" VARCHAR(128) NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "package_digest" VARCHAR(71),
    "document" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_workflow_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_workflow_schedules" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "run_owner" VARCHAR(64) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "source_pipeline_id" VARCHAR(512) NOT NULL,
    "source_record_id" VARCHAR(512) NOT NULL,
    "workflow_kind" "CloudWorkflowScheduleWorkflowKind" NOT NULL,
    "definition_source" VARCHAR(16),
    "definition_id" VARCHAR(512),
    "snapshot_id" INTEGER,
    "cron_expression" VARCHAR(256),
    "run_at" TIMESTAMP(3),
    "time_zone" VARCHAR(64) NOT NULL,
    "run_condition" TEXT,
    "enabled" BOOLEAN NOT NULL,
    "inputs" JSONB NOT NULL,
    "destination" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_workflow_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workflow_snapshots_external_id_key" ON "cloud_workflow_snapshots"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workflow_snapshots_user_id_pin_key_key" ON "cloud_workflow_snapshots"("user_id", "pin_key");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workflow_schedules_external_id_key" ON "cloud_workflow_schedules"("external_id");

-- CreateIndex
CREATE INDEX "cloud_workflow_schedules_user_id_source_pipeline_id_idx" ON "cloud_workflow_schedules"("user_id", "source_pipeline_id");

-- CreateIndex
CREATE INDEX "cloud_workflow_schedules_user_id_created_at_idx" ON "cloud_workflow_schedules"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "cloud_workflow_schedules_snapshot_id_idx" ON "cloud_workflow_schedules"("snapshot_id");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_workflow_schedules_user_id_source_record_id_key" ON "cloud_workflow_schedules"("user_id", "source_record_id");

-- AddForeignKey
ALTER TABLE "cloud_workflow_snapshots" ADD CONSTRAINT "cloud_workflow_snapshots_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_snapshot_id_fkey" FOREIGN KEY ("snapshot_id") REFERENCES "cloud_workflow_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A schedule pins exactly one workflow: a named definition or a snapshot.
ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_workflow_check"
  CHECK (
    ("workflow_kind" = 'DEFINITION'
      AND "definition_source" IN ('shared', 'curated', 'project')
      AND "definition_id" IS NOT NULL
      AND "snapshot_id" IS NULL)
    OR ("workflow_kind" = 'SNAPSHOT'
      AND "definition_source" IS NULL
      AND "definition_id" IS NULL
      AND "snapshot_id" IS NOT NULL)
  );

-- A cron expression or a one-time run, never both.
ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_trigger_check"
  CHECK (("cron_expression" IS NULL) <> ("run_at" IS NULL));

ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_run_owner_check"
  CHECK ("run_owner" ~ '^(personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$');

ALTER TABLE "cloud_workflow_schedules" ADD CONSTRAINT "cloud_workflow_schedules_revision_check"
  CHECK ("revision" >= 1);

ALTER TABLE "cloud_workflow_snapshots" ADD CONSTRAINT "cloud_workflow_snapshots_content_hash_check"
  CHECK ("content_hash" ~ '^[0-9a-f]{64}$');
