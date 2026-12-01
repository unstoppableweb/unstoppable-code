-- CAN-2253 memory usefulness judgments:
--   * memory_usefulness_judgments — per-fact LLM-judge usefulness labels for
--     DELIVERED memory injections ('load_bearing' | 'corroborating' |
--     'unused' | 'contradicted' | 'join_failed' | 'judge_failed'), produced by the worker's
--     transcript-grounded usefulness pass. Complements
--     memory_injection_judgments (topical relevance of retrieval candidates)
--     with behavioral impact of delivered facts.
--   * search_log_id is nullable with ON DELETE SET NULL so judgments outlive
--     the 90-day memory_search_logs TTL sweep; fact_id is deliberately NOT a
--     foreign key so labels survive fact expiry/invalidation (both mirror
--     memory_injection_judgments).
--   * The (search_log_id, fact_id, rubric_version) unique index is the
--     idempotency key for re-runs and doubles as the child-side FK index for
--     the TTL sweep's SET NULL (leading column search_log_id).
--   * evidence_quote_encrypted is decrypted-transcript content and never
--     persists as plaintext: it is envelope-encrypted at rest with the same
--     mechanism as memory_search_logs.query_text_encrypted, with the
--     master-key version in evidence_key_version. The daily sweep NULLs both
--     columns on any row whose search_log_id has gone NULL, so the
--     transcript-derived text never outlives the search log's 90-day TTL
--     (label/confidence/judge metadata survive for metrics).
-- Datastream note: no memory table is in datastream_publication (verified
-- against apps/web/manual-migrations/ per
-- docs/web-datastream-publication-changes.md), so the new table needs no
-- publication migration; it intentionally stays unreplicated like the rest
-- of the memory schema.

-- CreateTable
CREATE TABLE "memory_usefulness_judgments" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "search_log_id" UUID,
    "fact_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "evidence_quote_encrypted" TEXT,
    "evidence_key_version" INTEGER,
    "confidence" DOUBLE PRECISION,
    "judge_model" TEXT NOT NULL,
    "rubric_version" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_usefulness_judgments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "memory_usefulness_judgments_search_fact_rubric_key" ON "memory_usefulness_judgments"("search_log_id", "fact_id", "rubric_version");

-- CreateIndex
CREATE INDEX "memory_usefulness_judgments_organization_id_created_at_idx" ON "memory_usefulness_judgments"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "memory_usefulness_judgments_fact_id_idx" ON "memory_usefulness_judgments"("fact_id");

-- AddForeignKey
ALTER TABLE "memory_usefulness_judgments" ADD CONSTRAINT "memory_usefulness_judgments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_usefulness_judgments" ADD CONSTRAINT "memory_usefulness_judgments_search_log_id_fkey" FOREIGN KEY ("search_log_id") REFERENCES "memory_search_logs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
