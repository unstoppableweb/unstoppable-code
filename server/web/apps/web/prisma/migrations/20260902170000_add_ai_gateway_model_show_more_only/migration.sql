ALTER TABLE "ai_gateway_models"
ADD COLUMN "show_more_only" BOOLEAN NOT NULL DEFAULT false;

UPDATE "ai_gateway_models"
SET
  "show_more_only" = TRUE,
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE NOT "show_more_only"
  AND "client_model_id" IN (
    'claude-fable-5',
    'claude-opus-4.8',
    'claude-opus-4.7',
    'claude-opus-4.6',
    'gpt-5.4',
    'gpt-5.4-mini'
  );
