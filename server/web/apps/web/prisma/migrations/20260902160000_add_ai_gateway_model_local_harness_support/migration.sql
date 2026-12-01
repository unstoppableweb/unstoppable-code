ALTER TABLE "ai_gateway_models"
ADD COLUMN "requires_local_harness_support" BOOLEAN NOT NULL DEFAULT false;

UPDATE "ai_gateway_models"
SET
  "requires_local_harness_support" = true,
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE NOT "requires_local_harness_support"
  AND (
    "client_model_id" IN (
      'claude-fable-5-1'
    )
    OR "gateway_id" IN (
      'anthropic/claude-fable-5.1'
    )
  );
