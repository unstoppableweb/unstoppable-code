-- CAN-6914 (cloud pipelines CP-46): cloud workflow schedules fire with every
-- desktop closed. Each schedule keeps the scheduler's state: the revision
-- its next slot was armed for, that slot, the last one it fired and the
-- tick's lease. Each slot it fires is one row of
-- `web_core_cloud_schedule_firings` on its `core.initiatedWork.run`
-- operation, unique per schedule and slot, so a slot never fires twice.
-- Firings are deleted with their operation. Operational state only; not
-- published to Datastream.

-- CreateEnum
CREATE TYPE "WebCoreCloudScheduleFiringStatus" AS ENUM ('WAITING', 'LAUNCHING', 'LAUNCHED', 'SKIPPED', 'REFUSED', 'FAILED');

-- AlterTable
ALTER TABLE "cloud_workflow_schedules" ADD COLUMN     "armed_revision" INTEGER,
ADD COLUMN     "last_fired_at" TIMESTAMP(3),
ADD COLUMN     "last_fired_slot" VARCHAR(160),
ADD COLUMN     "lease_expires_at" TIMESTAMP(3),
ADD COLUMN     "lease_owner" VARCHAR(128),
ADD COLUMN     "next_fire_at" TIMESTAMP(3),
ADD COLUMN     "next_fire_slot" VARCHAR(160);

-- CreateTable
CREATE TABLE "web_core_cloud_schedule_firings" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "web_core_operation_id" INTEGER NOT NULL,
    "schedule_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "slot_key" VARCHAR(160) NOT NULL,
    "status" "WebCoreCloudScheduleFiringStatus" NOT NULL,
    "launch" JSONB NOT NULL,
    "worktree_id" UUID,
    "execution_id" UUID,
    "start_request" JSONB,
    "gate" VARCHAR(32),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "lease_expires_at" TIMESTAMP(3),
    "claim_token" UUID,
    "message" VARCHAR(4096),
    "failure_code" VARCHAR(512),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_schedule_firings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_schedule_firings_external_id_key" ON "web_core_cloud_schedule_firings"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_schedule_firings_web_core_operation_id_key" ON "web_core_cloud_schedule_firings"("web_core_operation_id");

-- CreateIndex
CREATE INDEX "web_core_cloud_schedule_firings_due_idx" ON "web_core_cloud_schedule_firings"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_schedule_firings_slot_key" ON "web_core_cloud_schedule_firings"("schedule_id", "slot_key");

-- CreateIndex
CREATE INDEX "cloud_workflow_schedules_due_idx" ON "cloud_workflow_schedules"("enabled", "next_fire_at");

-- AddForeignKey
ALTER TABLE "web_core_cloud_schedule_firings" ADD CONSTRAINT "web_core_cloud_schedule_firings_web_core_operation_id_fkey" FOREIGN KEY ("web_core_operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
