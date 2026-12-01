-- Use Luna for every LLM-backed ingestion stage in the global memory config.
-- Per-organization rows remain untouched and continue to override these values.
UPDATE memory_config
SET triage_model = 'gpt-5.6-luna',
    distill_model = 'gpt-5.6-luna',
    judge_model = 'gpt-5.6-luna',
    updated_at = CURRENT_TIMESTAMP
WHERE id = 0;
