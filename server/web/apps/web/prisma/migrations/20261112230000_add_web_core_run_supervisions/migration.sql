-- CAN-6619 (cloud pipelines CP-19): the run supervisor's record of each
-- admitted cloud run, claimed by supervisor workers with
-- FOR UPDATE SKIP LOCKED and woken by its durable timer. Additive: a new
-- enum and table; nothing existing changes.
--
-- PUBLICATION REVIEW: `web_core_run_supervisions` is operational state and is
-- not a member of `datastream_publication`, so no manual-migrations change is
-- required.

-- CreateEnum
CREATE TYPE "WebCoreRunSupervisionPhase" AS ENUM ('PENDING', 'PROVISIONING', 'LAUNCHING', 'RUNNING', 'RELEASING', 'PAUSED', 'ENDED');

-- CreateTable
CREATE TABLE "web_core_run_supervisions" (
    "id" SERIAL NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "phase" "WebCoreRunSupervisionPhase" NOT NULL,
    "incarnation" INTEGER NOT NULL DEFAULT 0,
    "incarnation_id" VARCHAR(128),
    "sandbox_id" VARCHAR(128),
    "process_id" VARCHAR(128),
    "state" JSONB NOT NULL,
    "wake_at" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "locked_by" VARCHAR(256),
    "locked_until" TIMESTAMP(3),
    "claim_token" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_run_supervisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_run_supervisions_operation_id_key" ON "web_core_run_supervisions"("operation_id");

-- CreateIndex
CREATE INDEX "web_core_run_supervisions_phase_wake_at_idx" ON "web_core_run_supervisions"("phase", "wake_at");

-- AddForeignKey
ALTER TABLE "web_core_run_supervisions" ADD CONSTRAINT "web_core_run_supervisions_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
