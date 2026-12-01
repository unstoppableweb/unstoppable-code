-- This forward-only data migration composes the already-applied
-- 20260729010100 seed to the canonical package.json catalog state. The original
-- seed must remain byte-identical so existing Prisma migration checksums stay valid.
UPDATE "ai_gateway_models" AS "model"
SET
  "gateway_id" = "expected"."gateway_id",
  "label" = "expected"."label",
  "recommended_harness" = "expected"."recommended_harness",
  "context_window" = "expected"."context_window",
  "supports_prompt_caching" = "expected"."supports_prompt_caching",
  "supported_thinking_levels" = "expected"."supported_thinking_levels",
  "tool_schema_profile" = "expected"."tool_schema_profile",
  "sort_order" = "expected"."sort_order",
  "updated_at" = CURRENT_TIMESTAMP
FROM (
  VALUES
    ('claude-fable-5', 'anthropic/claude-fable-5', 'Fable 5 1M', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 10),
    ('claude-opus-5', 'anthropic/claude-opus-5', 'Opus 5 1M', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 20),
    ('claude-sonnet-4.5', 'anthropic/claude-sonnet-4.5', 'Sonnet 5', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 30),
    ('claude-haiku-4.5', 'anthropic/claude-haiku-4.5', 'Haiku 4.5', 'claude'::"AiGatewayHarness", 200000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 40),
    ('gpt-5.6-sol', 'openai/gpt-5.6-sol', 'GPT 5.6 Sol', 'codex'::"AiGatewayHarness", 1100000, false, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 50),
    ('gpt-5.6-terra', 'openai/gpt-5.6-terra', 'GPT 5.6 Terra', 'codex'::"AiGatewayHarness", 1100000, false, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 60),
    ('gpt-5.6-luna', 'openai/gpt-5.6-luna', 'GPT 5.6 Luna', 'codex'::"AiGatewayHarness", 1100000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 70),
    ('gpt-5.5', 'openai/gpt-5.5', 'GPT 5.5', 'codex'::"AiGatewayHarness", 400000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 80),
    ('deepseek-v4-pro', 'deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 90),
    ('kimi-k2-thinking', 'moonshotai/kimi-k2-thinking', 'Kimi K2 Thinking', 'codex'::"AiGatewayHarness", 216000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 100),
    ('minimax-m3', 'minimax/minimax-m3', 'MiniMax M3', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 110),
    ('deepseek-v4-flash', 'deepseek/deepseek-v4-flash', 'DeepSeek V4 Flash', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 120),
    ('glm-5.2', 'zai/glm-5.2', 'GLM-5.2', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", 130),
    ('kimi-k3', 'moonshotai/kimi-k3', 'Kimi K3', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'flat'::"AiGatewayToolSchemaProfile", 140)
) AS "expected" (
  "client_model_id",
  "gateway_id",
  "label",
  "recommended_harness",
  "context_window",
  "supports_prompt_caching",
  "supported_thinking_levels",
  "tool_schema_profile",
  "sort_order"
)
WHERE "model"."client_model_id" = "expected"."client_model_id";
