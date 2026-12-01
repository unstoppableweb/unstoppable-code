-- Model families become data: a registry row per client-visible family
-- replaces the "AiGatewayModelFamily" enum. `custom` stays reserved for
-- organization gateway rows and can never be a registry key. The six seeded
-- families were served to every catalog version, so they keep
-- minimum_client_catalog_version = 1; every other family must use 8 or
-- higher, the first catalog version whose clients accept an arbitrary family
-- key, and defaults to 8. Before redeploying a web build older than this
-- migration, follow "Rolling back the family registry" in
-- docs/ai-gateway-model-catalog.md.
CREATE TABLE "ai_gateway_model_families" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "label" VARCHAR(96) NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "minimum_client_catalog_version" INTEGER NOT NULL DEFAULT 8,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_gateway_model_families_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_gateway_model_families_key_check" CHECK ("key" ~ '^[a-z0-9][a-z0-9-]{0,63}$' AND "key" <> 'custom'),
    CONSTRAINT "ai_gateway_model_families_minimum_client_catalog_version_check" CHECK (
      "minimum_client_catalog_version" >= 8
      OR (
        "key" IN ('anthropic', 'openai', 'deepseek', 'moonshot', 'minimax', 'zai')
        AND "minimum_client_catalog_version" >= 1
      )
    )
);

CREATE UNIQUE INDEX "ai_gateway_model_families_key_key" ON "ai_gateway_model_families"("key");

CREATE INDEX "ai_gateway_model_families_active_sort_order_idx" ON "ai_gateway_model_families"("active", "sort_order");

INSERT INTO "ai_gateway_model_families" ("key", "label", "sort_order", "minimum_client_catalog_version") VALUES
  ('anthropic', 'Anthropic', 10, 1),
  ('openai', 'OpenAI', 20, 1),
  ('deepseek', 'DeepSeek', 30, 1),
  ('moonshot', 'Moonshot AI', 40, 1),
  ('minimax', 'MiniMax', 50, 1),
  ('zai', 'Z.ai', 60, 1);

-- The type change rebuilds "ai_gateway_models_family_active_sort_order_idx"
-- in place, so the existing index keeps serving family-scoped reads.
ALTER TABLE "ai_gateway_models"
  ALTER COLUMN "family" SET DATA TYPE VARCHAR(64) USING "family"::text;

DROP TYPE "AiGatewayModelFamily";

ALTER TABLE "ai_gateway_models" ADD CONSTRAINT "ai_gateway_models_family_fkey" FOREIGN KEY ("family") REFERENCES "ai_gateway_model_families"("key") ON DELETE RESTRICT ON UPDATE RESTRICT;
