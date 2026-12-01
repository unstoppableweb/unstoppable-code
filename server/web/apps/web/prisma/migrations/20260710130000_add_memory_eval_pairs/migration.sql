-- query_text is stored plaintext, but its provenance differs by slice and it is
-- NOT uniformly reviewer-scrubbed, so this table must not be treated as
-- export-safe:
--   * cross_session rows are curated and manually reviewed before insert.
--   * same_session rows are auto-derived from model session summaries and only
--     pass a token-Jaccard leakage check against the target fact — they are not
--     human-reviewed and may contain conversation-derived content.
CREATE TABLE "memory_eval_pairs" (
    "id" TEXT NOT NULL,
    "slice" TEXT NOT NULL,
    "query_text" TEXT NOT NULL,
    "expected_fact_ids" TEXT[] NOT NULL,
    "source_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_eval_pairs_pkey" PRIMARY KEY ("id")
);
