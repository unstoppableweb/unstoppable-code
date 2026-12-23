UPDATE "ai_gateway_models" AS "model"
SET
  "provider_model_id" = "seed"."provider_model_id",
  "revision" = "model"."revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
FROM (VALUES
  ('anthropic/claude-opus-5.6', 'claude-opus-5-6'),
  ('anthropic/claude-sonnet-5.6', 'claude-sonnet-5-6')
) AS "seed" ("gateway_id", "provider_model_id")
WHERE "model"."gateway_id" = "seed"."gateway_id"
  AND "model"."provider_model_id" IS NULL;
