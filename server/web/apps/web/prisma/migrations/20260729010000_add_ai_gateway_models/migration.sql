CREATE TYPE "AiGatewayHarness" AS ENUM ('claude', 'codex');
CREATE TYPE "AiGatewayThinkingLevel" AS ENUM (
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
);
CREATE TYPE "AiGatewayToolSchemaProfile" AS ENUM ('standard', 'flat');

COMMENT ON TYPE "AiGatewayToolSchemaProfile" IS
  'Controls only projection of client-generated JSON Schemas for dynamically injected tools. standard preserves schemas; flat recursively removes allOf, anyOf, oneOf, not, if, then, and else. Runtime validation remains authoritative; this is not a model-quality, security, or reasoning profile.';

CREATE TABLE "ai_gateway_models" (
  "id" SERIAL NOT NULL,
  "client_model_id" VARCHAR(160) NOT NULL,
  "gateway_id" VARCHAR(256) NOT NULL,
  "label" VARCHAR(96) NOT NULL,
  "recommended_harness" "AiGatewayHarness" NOT NULL,
  "context_window" INTEGER NOT NULL,
  "supports_prompt_caching" BOOLEAN NOT NULL DEFAULT false,
  "supported_thinking_levels" "AiGatewayThinkingLevel"[] NOT NULL DEFAULT ARRAY[]::"AiGatewayThinkingLevel"[],
  "tool_schema_profile" "AiGatewayToolSchemaProfile" NOT NULL DEFAULT 'standard',
  "active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ai_gateway_models_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ai_gateway_models_context_window_check" CHECK ("context_window" > 0),
  CONSTRAINT "ai_gateway_models_revision_check" CHECK ("revision" > 0),
  CONSTRAINT "ai_gateway_models_client_model_id_check" CHECK (
    "client_model_id" ~ '^[a-z0-9]+([._-][a-z0-9]+)*$'
  ),
  CONSTRAINT "ai_gateway_models_gateway_id_check" CHECK (
    "gateway_id" ~ '^[a-z0-9-]+/[^/[:space:]][^[:space:]]*$'
  )
);

COMMENT ON COLUMN "ai_gateway_models"."tool_schema_profile" IS
  'Controls only projection of client-generated JSON Schemas for dynamically injected tools. standard preserves schemas; flat recursively removes allOf, anyOf, oneOf, not, if, then, and else while retaining ordinary schema fields. Runtime validation remains authoritative.';

CREATE UNIQUE INDEX "ai_gateway_models_client_model_id_key"
  ON "ai_gateway_models"("client_model_id");
CREATE UNIQUE INDEX "ai_gateway_models_gateway_id_key"
  ON "ai_gateway_models"("gateway_id");
CREATE INDEX "ai_gateway_models_active_sort_order_idx"
  ON "ai_gateway_models"("active", "sort_order");
CREATE INDEX "ai_gateway_models_recommended_harness_active_idx"
  ON "ai_gateway_models"("recommended_harness", "active");
