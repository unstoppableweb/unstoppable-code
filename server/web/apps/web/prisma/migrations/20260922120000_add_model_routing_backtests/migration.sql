-- Automatic model routing backtests. Both tables are text-free (ids, model ids,
-- costs, probabilities) and are published to datastream_publication by the
-- paired manual migration 20260922_add_model_routing_backtests_to_datastream_publication.
-- CreateEnum
CREATE TYPE "ModelRoutingBacktestStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ModelRoutingBacktestSubjectKind" AS ENUM ('ORGANIZATION', 'USER');

-- CreateEnum
CREATE TYPE "ModelRoutingBacktestMode" AS ENUM ('SAMPLE', 'FULL');

-- CreateTable
CREATE TABLE "model_routing_backtests" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "subject_kind" "ModelRoutingBacktestSubjectKind" NOT NULL,
    "organization_id" INTEGER,
    "requested_by_user_id" INTEGER NOT NULL,
    "filter_scope" VARCHAR(16) NOT NULL,
    "filter_team_id" INTEGER,
    "filter_user_id" INTEGER,
    "cache_key" VARCHAR(64) NOT NULL,
    "range_start" TIMESTAMP(3) NOT NULL,
    "range_end" TIMESTAMP(3) NOT NULL,
    "status" "ModelRoutingBacktestStatus" NOT NULL,
    "mode" "ModelRoutingBacktestMode" NOT NULL,
    "eligible_turn_count" INTEGER NOT NULL DEFAULT 0,
    "planned_turn_count" INTEGER NOT NULL DEFAULT 0,
    "replayed_turn_count" INTEGER NOT NULL DEFAULT 0,
    "coverage_turn_count" INTEGER NOT NULL DEFAULT 0,
    "estimated_cost_usd" DECIMAL(18,12) NOT NULL,
    "baseline_cost_usd" DECIMAL(18,12),
    "auto_cost_usd" DECIMAL(18,12),
    "routing_cost_usd" DECIMAL(18,12),
    "extrapolated_savings_usd" DECIMAL(18,12),
    "savings_low_usd" DECIMAL(18,12),
    "savings_high_usd" DECIMAL(18,12),
    "result" JSONB,
    "rate_revision" VARCHAR(64) NOT NULL,
    "jev_model_version" VARCHAR(64) NOT NULL,
    "failure_code" VARCHAR(64),
    "error" VARCHAR(512),
    "locked_by" VARCHAR(128),
    "locked_at" TIMESTAMP(3),
    "last_heartbeat_at" TIMESTAMP(3),
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "running_ms" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_routing_backtests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "model_routing_backtest_turns" (
    "id" SERIAL NOT NULL,
    "backtest_id" INTEGER NOT NULL,
    "transcript_turn_id" INTEGER NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "provider" "TelemetryAgentProvider" NOT NULL,
    "actual_model" VARCHAR(256) NOT NULL,
    "auto_model" VARCHAR(256) NOT NULL,
    "kept_for_cache" BOOLEAN NOT NULL DEFAULT false,
    "subscription_lane" BOOLEAN NOT NULL DEFAULT false,
    "baseline_cost_usd" DECIMAL(18,12) NOT NULL,
    "auto_cost_usd" DECIMAL(18,12) NOT NULL,
    "routing_cost_usd" DECIMAL(18,12) NOT NULL,
    "probability" DECIMAL(10,9),
    "confidence" DECIMAL(10,9),
    "fallback_reason" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_routing_backtest_turns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "model_routing_backtests_external_id_key" ON "model_routing_backtests"("external_id");

-- CreateIndex
CREATE INDEX "model_routing_backtests_status_last_heartbeat_at_idx" ON "model_routing_backtests"("status", "last_heartbeat_at");

-- CreateIndex
CREATE INDEX "model_routing_backtests_cache_key_created_at_idx" ON "model_routing_backtests"("cache_key", "created_at");

-- CreateIndex
CREATE INDEX "model_routing_backtests_organization_id_created_at_idx" ON "model_routing_backtests"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "model_routing_backtests_requested_by_user_id_created_at_idx" ON "model_routing_backtests"("requested_by_user_id", "created_at");

-- CreateIndex
CREATE INDEX "model_routing_backtest_turns_transcript_turn_id_idx" ON "model_routing_backtest_turns"("transcript_turn_id");

-- CreateIndex
CREATE UNIQUE INDEX "model_routing_backtest_turns_backtest_id_transcript_turn_id_key" ON "model_routing_backtest_turns"("backtest_id", "transcript_turn_id");

-- AddForeignKey
ALTER TABLE "model_routing_backtests" ADD CONSTRAINT "model_routing_backtests_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_routing_backtests" ADD CONSTRAINT "model_routing_backtests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_routing_backtest_turns" ADD CONSTRAINT "model_routing_backtest_turns_backtest_id_fkey" FOREIGN KEY ("backtest_id") REFERENCES "model_routing_backtests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "model_routing_backtest_turns" ADD CONSTRAINT "model_routing_backtest_turns_transcript_turn_id_fkey" FOREIGN KEY ("transcript_turn_id") REFERENCES "transcript_turns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
