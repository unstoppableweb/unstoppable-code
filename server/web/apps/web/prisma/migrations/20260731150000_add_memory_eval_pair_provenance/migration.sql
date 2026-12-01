-- Carry the memory_search_logs protections onto feedback-derived eval pairs:
-- created_by_user_id records the user whose search produced the mined row
-- (ON DELETE CASCADE so account erasure removes the derived copy of their
-- query text), and query_key_version marks rows whose query_text holds an
-- envelope-encrypted payload rather than curated plaintext (NULL = plaintext
-- curated/synthetic row). Retention for encrypted derived rows is enforced by
-- the worker sweep on the shared search-log TTL.
ALTER TABLE memory_eval_pairs
    ADD COLUMN query_key_version INT,
    ADD COLUMN created_by_user_id INT REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX memory_eval_pairs_created_by_user
    ON memory_eval_pairs(created_by_user_id);
