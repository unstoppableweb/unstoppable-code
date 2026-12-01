ALTER TABLE "ai_gateway_models"
ADD COLUMN "minimum_client_catalog_version" INTEGER NOT NULL DEFAULT 1,
ADD CONSTRAINT "ai_gateway_models_minimum_client_catalog_version_check"
CHECK ("minimum_client_catalog_version" >= 1);

UPDATE "ai_gateway_models"
SET
  "minimum_client_catalog_version" = 5,
  "active" = FALSE,
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE "gateway_id" = 'anthropic/claude-fable-5.1'
  AND (
    "minimum_client_catalog_version" <> 5
    OR "active" <> FALSE
  );
