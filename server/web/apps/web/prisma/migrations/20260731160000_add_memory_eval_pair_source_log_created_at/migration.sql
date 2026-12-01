-- Anchor derived-row retention on the ORIGINATING search log's created_at.
-- Miners can mint eval pairs from memory_search_logs rows that are already
-- deep into their 90-day window (the near-miss miner walks the full backlog,
-- the negative miner waits for accumulated feedback), so sweeping on the
-- derived row's own created_at would let a copied query survive up to ~180
-- days. The worker sweep now deletes derived rows when
-- COALESCE(source_log_created_at, created_at) passes the search-log TTL;
-- NULL (curated/synthetic rows and pre-provenance derived rows) falls back
-- to the row's own created_at. TIMESTAMP(3) matches the
-- memory_search_logs.created_at column this value is copied from.
ALTER TABLE memory_eval_pairs
    ADD COLUMN source_log_created_at TIMESTAMP(3);
