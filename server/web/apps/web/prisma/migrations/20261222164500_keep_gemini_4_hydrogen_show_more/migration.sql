-- Puts Gemini 4 Hydrogen back under Show more. Operators moved it there on
-- 2026-12-19, and the 20261221203438 catalog sync reset it to the main picker.
-- Changes only that row, and only while it is out of Show more. Advances
-- "revision" so a stale If-Match is refused.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `ai_gateway_models` is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.
UPDATE "ai_gateway_models"
SET
  "show_more_only" = TRUE,
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE "client_model_id" = 'gemini-4-hydrogen'
  AND "show_more_only" = FALSE;
