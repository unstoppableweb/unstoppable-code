ALTER TABLE memory_fact_feedback
    ADD COLUMN search_id UUID;

-- Existing append-only rows predate retrieval-occurrence provenance. They
-- cannot be safely assigned to a search, so keep them as historical signal
-- while applying one-submission semantics to all new rows.
-- search_id intentionally has no foreign key: search logs expire after 90 days,
-- while submitted feedback is durable and must survive that retention sweep.
CREATE UNIQUE INDEX memory_fact_feedback_user_search_fact_key
    ON memory_fact_feedback(user_id, search_id, fact_id);

CREATE INDEX memory_fact_feedback_search
    ON memory_fact_feedback(search_id);
