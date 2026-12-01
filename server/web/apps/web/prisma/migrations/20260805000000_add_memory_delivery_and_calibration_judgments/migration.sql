-- CAN-1968 org-memory reliability hardening:
--   * memory_search_logs.delivered_at — client delivery ack timestamp, set once
--     by POST memory/delivered so a client-side drop is distinguishable from a
--     gate-fail. Null means never acked.
--   * memory_injection_judgments — per-fact LLM-judge relevance labels feeding
--     tau calibration. fact_id is deliberately NOT a foreign key so labels
--     survive fact expiry/invalidation.
--   * memory_calibration_runs — immutable calibration sweep records (curves,
--     feasibility-guarded selected taus, configured taus for drift detection).
-- Datastream note: no memory table is in datastream_publication (verified
-- against apps/web/manual-migrations/ per
-- docs/web-datastream-publication-changes.md), so neither the new column nor
-- the new tables need a publication migration; they intentionally stay
-- unreplicated like the rest of the memory schema.

-- AlterTable
ALTER TABLE "memory_search_logs" ADD COLUMN     "delivered_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "memory_injection_judgments" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "search_log_id" UUID,
    "fact_id" UUID NOT NULL,
    "rerank_score" DOUBLE PRECISION,
    "vector_cosine" DOUBLE PRECISION,
    "label" TEXT NOT NULL,
    "judge_model" TEXT NOT NULL,
    "rubric_version" TEXT NOT NULL,
    "regime" TEXT NOT NULL,
    "votes" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_injection_judgments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_calibration_runs" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "regime" TEXT NOT NULL,
    "judged_pairs" INTEGER NOT NULL,
    "rerank_curve" JSONB NOT NULL,
    "cosine_curve" JSONB NOT NULL,
    "selected_tau_rerank" DOUBLE PRECISION,
    "selected_tau_cosine" DOUBLE PRECISION,
    "feasible" BOOLEAN NOT NULL,
    "configured_tau_rerank" DOUBLE PRECISION NOT NULL,
    "configured_tau_cosine" DOUBLE PRECISION,
    "drift_alerted" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_calibration_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "memory_injection_judgments_organization_id_created_at_idx" ON "memory_injection_judgments"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "memory_injection_judgments_fact_id_idx" ON "memory_injection_judgments"("fact_id");

-- CreateIndex
-- Child-side FK index: the search-log retention sweep bulk-deletes parent
-- memory_search_logs rows, and each ON DELETE SET NULL must find referencing
-- judgments without scanning the table (mirrors memory_fact_feedback_search_log).
CREATE INDEX "memory_injection_judgments_search_log_id_idx" ON "memory_injection_judgments"("search_log_id");

-- CreateIndex
CREATE INDEX "memory_calibration_runs_organization_id_created_at_idx" ON "memory_calibration_runs"("organization_id", "created_at");

-- AddForeignKey
ALTER TABLE "memory_injection_judgments" ADD CONSTRAINT "memory_injection_judgments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_injection_judgments" ADD CONSTRAINT "memory_injection_judgments_search_log_id_fkey" FOREIGN KEY ("search_log_id") REFERENCES "memory_search_logs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_calibration_runs" ADD CONSTRAINT "memory_calibration_runs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
