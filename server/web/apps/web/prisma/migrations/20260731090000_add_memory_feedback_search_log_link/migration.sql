-- Link each feedback row to the memory_search_logs row whose injection the
-- user rated (tau calibration joins). Nullable with ON DELETE SET NULL so
-- feedback outlives the 90-day search-log TTL cleanup.
ALTER TABLE memory_fact_feedback
    ADD COLUMN search_log_id UUID REFERENCES memory_search_logs(id) ON DELETE SET NULL;

CREATE INDEX memory_fact_feedback_search_log
    ON memory_fact_feedback(search_log_id);
