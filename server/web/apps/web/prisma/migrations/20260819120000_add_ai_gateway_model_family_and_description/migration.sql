CREATE TYPE "AiGatewayModelFamily" AS ENUM (
  'anthropic',
  'openai',
  'deepseek',
  'moonshot',
  'minimax',
  'zai'
);

ALTER TABLE "ai_gateway_models"
  ADD COLUMN "family" "AiGatewayModelFamily",
  ADD COLUMN "description" VARCHAR(256);

UPDATE "ai_gateway_models"
SET
  "family" = (
    CASE
      WHEN "gateway_id" LIKE 'anthropic/%' THEN 'anthropic'
      WHEN "gateway_id" LIKE 'openai/%' THEN 'openai'
      WHEN "gateway_id" LIKE 'deepseek/%' THEN 'deepseek'
      WHEN "gateway_id" LIKE 'moonshotai/%' THEN 'moonshot'
      WHEN "gateway_id" LIKE 'minimax/%' THEN 'minimax'
      WHEN "gateway_id" LIKE 'zai/%' THEN 'zai'
    END
  )::"AiGatewayModelFamily",
  "description" = CASE "gateway_id"
    WHEN 'anthropic/claude-fable-5' THEN 'Most capable Claude model, for demanding reasoning and long-horizon agentic work'
    WHEN 'anthropic/claude-haiku-4.5' THEN 'Fastest, lowest-cost Claude model, for high-throughput agent tasks'
    WHEN 'anthropic/claude-opus-5' THEN 'Highly capable Claude model, for agentic coding and professional knowledge work'
    WHEN 'anthropic/claude-sonnet-4.5' THEN 'Balanced Claude model, for everyday coding and tool use'
    WHEN 'deepseek/deepseek-v4-flash' THEN 'Lowest-cost open model, for high-volume extraction, classification, and short answers'
    WHEN 'deepseek/deepseek-v4-pro' THEN 'High-capability open model, for multi-step reasoning and tool-using agents'
    WHEN 'minimax/minimax-m3' THEN 'Low-cost multimodal model, for coding, computer use, and browser automation'
    WHEN 'moonshotai/kimi-k2-thinking' THEN 'Explicit-reasoning open model, for algorithm design and long tool chains'
    WHEN 'moonshotai/kimi-k3' THEN 'Premium multimodal model, for long-horizon engineering and visual debugging'
    WHEN 'openai/gpt-5.5' THEN 'General-purpose Codex model'
    WHEN 'openai/gpt-5.6-luna' THEN 'Fast Codex model for focused coding tasks'
    WHEN 'openai/gpt-5.6-sol' THEN 'Frontier Codex model for complex coding work'
    WHEN 'openai/gpt-5.6-terra' THEN 'Balanced Codex model for everyday development'
    WHEN 'zai/glm-5.2' THEN 'Open-weight coding model, for project-scale refactors and repo-wide work'
    ELSE "description"
  END;

-- The backfill above only maps the vendor prefixes that ship in the seed. A row
-- created through the admin API with any other prefix would still be NULL here
-- and would fail the SET NOT NULL below with a bare constraint violation, which
-- gives whoever is running the deploy nothing to act on. Fail loudly instead,
-- naming the rows that need a mapping.
DO $$
DECLARE
  unmapped text;
BEGIN
  SELECT string_agg(DISTINCT "gateway_id", ', ' ORDER BY "gateway_id")
    INTO unmapped
    FROM "ai_gateway_models"
   WHERE "family" IS NULL;

  IF unmapped IS NOT NULL THEN
    RAISE EXCEPTION
      'Cannot set ai_gateway_models.family NOT NULL: no family mapping for gateway_id(s): %. Add the vendor to the AiGatewayModelFamily enum and to this backfill, or remove/repoint the offending row(s), then re-run the migration.',
      unmapped;
  END IF;
END $$;

ALTER TABLE "ai_gateway_models"
  ALTER COLUMN "family" SET NOT NULL;

CREATE INDEX "ai_gateway_models_family_active_sort_order_idx"
  ON "ai_gateway_models"("family", "active", "sort_order");
