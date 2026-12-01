-- Anthropic's own model id for the claude-fable-5.2 catalog row, which the
-- 20261123180405 catalog sync inserts after the 20261120170100 provider id
-- backfill already ran. Without it, cloud chats on a person's own Anthropic
-- key never offer Fable 5.2 once the row is activated. The catalog sync
-- generator doesn't own this column (docs/harness-model-updates.md). Fills
-- only a NULL value, so an operator-set id is kept, and advances "revision"
-- so a stale If-Match is refused.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `ai_gateway_models` is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.
UPDATE "ai_gateway_models"
SET
  "provider_model_id" = 'claude-fable-5-2',
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE "gateway_id" = 'anthropic/claude-fable-5.2'
  AND "provider_model_id" IS NULL;
