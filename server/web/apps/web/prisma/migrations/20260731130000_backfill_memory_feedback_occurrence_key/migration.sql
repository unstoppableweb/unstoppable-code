-- CAN-1812 may already have persisted feedback using only search_log_id.
-- Promote the earliest row for each occurrence to the durable search_id key.
-- Later duplicate rows remain historical with search_id NULL so the new unique
-- occurrence index is respected during rollout.
WITH ranked_feedback AS (
    SELECT
        id,
        ROW_NUMBER() OVER (
            PARTITION BY user_id, search_log_id, fact_id
            ORDER BY created_at ASC, id ASC
        ) AS occurrence_rank
    FROM memory_fact_feedback
    WHERE search_id IS NULL
      AND search_log_id IS NOT NULL
)
UPDATE memory_fact_feedback AS feedback
SET search_id = feedback.search_log_id
FROM ranked_feedback
WHERE feedback.id = ranked_feedback.id
  AND ranked_feedback.occurrence_rank = 1
  AND NOT EXISTS (
      SELECT 1
      FROM memory_fact_feedback AS existing
      WHERE existing.user_id = feedback.user_id
        AND existing.search_id = feedback.search_log_id
        AND existing.fact_id = feedback.fact_id
  );
