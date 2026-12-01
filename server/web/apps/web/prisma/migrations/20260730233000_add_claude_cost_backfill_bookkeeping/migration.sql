-- CAN-1804 bookkeeping for the reset-aware Claude turn-cost backfill.
-- This additive migration creates only durable run and per-turn audit state;
-- it does not execute the repair.
--
-- Datastream publication decision:
--   * claude_cost_backfill_runs and claude_cost_backfill_turns are operator
--     audit trails with no analytics consumer and are intentionally not
--     replicated.
--   * transcript_turns.total_cost_usd is already in that table's explicit
--     publication column list, which remains unchanged.

-- CreateEnum
CREATE TYPE "ClaudeCostBackfillRunStatus" AS ENUM (
  'RUNNING',
  'COMPLETED',
  'FAILED'
);

-- CreateTable
CREATE TABLE "claude_cost_backfill_runs" (
  "id" BIGSERIAL NOT NULL,
  "repair_key" VARCHAR(128) NOT NULL,
  "lower_updated_at_exclusive" TIMESTAMPTZ(6),
  "upper_updated_at_inclusive" TIMESTAMPTZ(6) NOT NULL,
  "status" "ClaudeCostBackfillRunStatus" NOT NULL,
  "processed_rows" BIGINT NOT NULL DEFAULT 0,
  "completed_at" TIMESTAMP(3),
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "claude_cost_backfill_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "claude_cost_backfill_turns" (
  "id" BIGSERIAL NOT NULL,
  "run_id" BIGINT NOT NULL,
  "transcript_turn_id" INTEGER NOT NULL,
  "original_total_cost_usd" DECIMAL(12, 6) NOT NULL,
  "corrected_total_cost_usd" DECIMAL(12, 6) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "claude_cost_backfill_turns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "claude_cost_backfill_runs_repair_key_upper_updated_at_inclu_key"
  ON "claude_cost_backfill_runs"(
    "repair_key",
    "upper_updated_at_inclusive"
  );

-- Match the ordinary lookup index declared in schema.prisma.
CREATE INDEX "claude_cost_backfill_runs_repair_key_status_idx"
  ON "claude_cost_backfill_runs"("repair_key", "status");

-- Prisma cannot express partial indexes. Keep this SQL-only index under a
-- distinct name so Prisma never confuses it with the ordinary lookup index.
-- This is the crash-recovery invariant allowing only one incomplete run/key.
CREATE UNIQUE INDEX "claude_cost_backfill_runs_one_incomplete_repair_key_idx"
  ON "claude_cost_backfill_runs"("repair_key")
  WHERE "status" IN (
    'RUNNING'::"ClaudeCostBackfillRunStatus",
    'FAILED'::"ClaudeCostBackfillRunStatus"
  );

-- CreateIndex
CREATE UNIQUE INDEX "claude_cost_backfill_turns_transcript_turn_id_key"
  ON "claude_cost_backfill_turns"("transcript_turn_id");

-- CreateIndex
CREATE INDEX "claude_cost_backfill_turns_run_id_idx"
  ON "claude_cost_backfill_turns"("run_id");

-- AddForeignKey
ALTER TABLE "claude_cost_backfill_turns"
  ADD CONSTRAINT "claude_cost_backfill_turns_run_id_fkey"
  FOREIGN KEY ("run_id") REFERENCES "claude_cost_backfill_runs"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "claude_cost_backfill_turns"
  ADD CONSTRAINT "claude_cost_backfill_turns_transcript_turn_id_fkey"
  FOREIGN KEY ("transcript_turn_id") REFERENCES "transcript_turns"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
