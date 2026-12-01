-- CAN-6882 (cloud pipelines CP-48): a cloud worktree hook firing's actions,
-- one row per action of its `core.initiatedWork.run` operation, so a
-- workflow action waits its turn on the worktree durably and starts its
-- cloud run once; and the hook events accepted before their reporter is
-- answered, so none is lost. Firings are deleted with their operation.
-- New operational tables only; they are not published to Datastream.
-- The cloud hooks' reconciler reads recent pre-commit failures from the run
-- event log through a partial index (Prisma declares it as a column-list
-- placeholder with the same name).

-- CreateEnum
CREATE TYPE "WebCoreCloudHookFiringStatus" AS ENUM ('WAITING', 'LAUNCHING', 'LAUNCHED', 'SKIPPED', 'REFUSED', 'FAILED');

-- CreateEnum
CREATE TYPE "WebCoreCloudHookEventStatus" AS ENUM ('PENDING', 'DISPATCHED', 'FAILED');

-- CreateTable
CREATE TABLE "web_core_cloud_hook_firings" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "web_core_operation_id" INTEGER NOT NULL,
    "action_index" INTEGER NOT NULL,
    "worktree_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "status" "WebCoreCloudHookFiringStatus" NOT NULL,
    "allow_concurrency" BOOLEAN NOT NULL,
    "launch" JSONB,
    "execution_id" UUID,
    "waited" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "lease_expires_at" TIMESTAMP(3),
    "claim_token" UUID,
    "message" VARCHAR(4096),
    "failure_code" VARCHAR(512),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_hook_firings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "web_core_cloud_hook_events" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "receipt_key" VARCHAR(128) NOT NULL,
    "occurrence_key" VARCHAR(512) NOT NULL,
    "event" JSONB NOT NULL,
    "status" "WebCoreCloudHookEventStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "message" VARCHAR(4096),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_hook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_hook_firings_external_id_key" ON "web_core_cloud_hook_firings"("external_id");

-- CreateIndex
CREATE INDEX "web_core_cloud_hook_firings_worktree_idx" ON "web_core_cloud_hook_firings"("worktree_id", "status", "id");

-- CreateIndex
CREATE INDEX "web_core_cloud_hook_firings_due_idx" ON "web_core_cloud_hook_firings"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_hook_firings_action_key" ON "web_core_cloud_hook_firings"("web_core_operation_id", "action_index");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_hook_events_external_id_key" ON "web_core_cloud_hook_events"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "web_core_cloud_hook_events_receipt_key_key" ON "web_core_cloud_hook_events"("receipt_key");

-- CreateIndex
CREATE INDEX "web_core_cloud_hook_events_due_idx" ON "web_core_cloud_hook_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "web_core_cloud_hook_events_retention_idx" ON "web_core_cloud_hook_events"("status", "updated_at");

-- CreateIndex
CREATE INDEX "web_core_cloud_hook_events_occurrence_idx" ON "web_core_cloud_hook_events"("occurrence_key");

-- CreateIndex
CREATE INDEX "web_core_execution_events_precommit_idx" ON "web_core_execution_events"("type", "created_at") WHERE "type" = 'precommit_failure';

-- AddForeignKey
ALTER TABLE "web_core_cloud_hook_firings" ADD CONSTRAINT "web_core_cloud_hook_firings_web_core_operation_id_fkey" FOREIGN KEY ("web_core_operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

