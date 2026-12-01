-- This forward-only data migration composes the already-applied catalog
-- migrations to the canonical package.json catalog state. Expected rows are
-- upserted by client_model_id. Newly added models use their generated initial
-- activation state. Generator-owned rows that left the catalog are retired
-- with active = FALSE
-- (the admin API's soft-deactivation contract); catalog rows are never
-- hard-deleted. Runtime "active" state is otherwise operator-owned — a
-- conflict never touches it, so an admin deactivation survives this deploy
-- and a retired-then-returning model stays retired until an operator
-- reactivates it via PATCH. Retirement is scoped to the generator ownership
-- ledger, so admin-created API-only rows are never deactivated. Every row
-- this migration actually changes advances "revision" so stale If-Match
-- requests are rejected, while a no-op replay leaves rows untouched.
-- Package-provided Cursor mappings fill only NULL values on conflict; an
-- existing operator-selected mapping is preserved.
-- Applied catalog migrations must remain byte-identical so existing Prisma
-- migration checksums stay valid; this file is rewritable only until it
-- ships, after which scripts/verify-ai-gateway-model-catalog-db.mjs
-- --write-seed emits a new dated forward migration instead.
INSERT INTO "ai_gateway_models" (
  "client_model_id",
  "gateway_id",
  "cursor_model_id",
  "label",
  "family",
  "description",
  "recommended_harness",
  "context_window",
  "supports_prompt_caching",
  "supported_thinking_levels",
  "tool_schema_profile",
  "active",
  "sort_order",
  "show_more_only"
) VALUES
  ('claude-fable-5.1', 'anthropic/claude-fable-5.1', 'claude-fable-5-1', 'Fable 5.1', 'anthropic'::"AiGatewayModelFamily", 'Most capable Claude model, for demanding reasoning and long-horizon agentic work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 10, false),
  ('claude-opus-5.5', 'anthropic/claude-opus-5.5', 'claude-opus-5-5', 'Opus 5.5', 'anthropic'::"AiGatewayModelFamily", 'Highly capable Claude model, for agentic coding and professional knowledge work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 20, false),
  ('claude-opus-5', 'anthropic/claude-opus-5', 'claude-opus-5', 'Opus 5', 'anthropic'::"AiGatewayModelFamily", 'Highly capable Claude model, for agentic coding and professional knowledge work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 30, true),
  ('claude-sonnet-5', 'anthropic/claude-sonnet-5', 'claude-sonnet-5', 'Sonnet 5', 'anthropic'::"AiGatewayModelFamily", 'Balanced Claude model, for everyday coding and tool use', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 40, false),
  ('claude-haiku-4.5', 'anthropic/claude-haiku-4.5', 'claude-haiku-4-5', 'Haiku 4.5', 'anthropic'::"AiGatewayModelFamily", 'Fastest, lowest-cost Claude model, for high-throughput agent tasks', 'claude'::"AiGatewayHarness", 200000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 50, false),
  ('gpt-5.6-sol', 'openai/gpt-5.6-sol', 'gpt-5.6-sol', 'GPT 5.6 Sol', 'openai'::"AiGatewayModelFamily", 'Reliable Codex model for complex coding work', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 50, false),
  ('claude-fable-5', 'anthropic/claude-fable-5', 'claude-fable-5', 'Fable 5', 'anthropic'::"AiGatewayModelFamily", 'Previous-generation Claude model for demanding reasoning and long-horizon agentic work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 51, true),
  ('claude-opus-4.8', 'anthropic/claude-opus-4.8', 'claude-opus-4-8', 'Opus 4.8', 'anthropic'::"AiGatewayModelFamily", 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 52, true),
  ('claude-opus-4.7', 'anthropic/claude-opus-4.7', 'claude-opus-4-7', 'Opus 4.7', 'anthropic'::"AiGatewayModelFamily", 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 53, true),
  ('claude-opus-4.6', 'anthropic/claude-opus-4.6', 'claude-opus-4-6', 'Opus 4.6', 'anthropic'::"AiGatewayModelFamily", 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 54, true),
  ('gpt-5.6-terra', 'openai/gpt-5.6-terra', 'gpt-5.6-terra', 'GPT 5.6 Terra', 'openai'::"AiGatewayModelFamily", 'Balanced Codex model for everyday development', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 60, false),
  ('gpt-5.6-luna', 'openai/gpt-5.6-luna', 'gpt-5.6-luna', 'GPT 5.6 Luna', 'openai'::"AiGatewayModelFamily", 'Fast Codex model for focused coding tasks', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 70, false),
  ('gpt-5.5', 'openai/gpt-5.5', 'gpt-5.5', 'GPT 5.5', 'openai'::"AiGatewayModelFamily", 'General-purpose Codex model', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 80, true),
  ('gpt-5.4', 'openai/gpt-5.4', 'gpt-5.4', 'GPT 5.4', 'openai'::"AiGatewayModelFamily", 'Previous-generation Codex model for general-purpose coding work', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 81, true),
  ('gpt-5.4-mini', 'openai/gpt-5.4-mini', 'gpt-5.4-mini', 'GPT 5.4 Mini', 'openai'::"AiGatewayModelFamily", 'Fast previous-generation Codex model for focused coding tasks', 'codex'::"AiGatewayHarness", 400000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 82, true),
  ('deepseek-v4-pro', 'deepseek/deepseek-v4-pro', NULL::varchar(160), 'DeepSeek V4 Pro', 'deepseek'::"AiGatewayModelFamily", 'High-capability open model, for multi-step reasoning and tool-using agents', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 90, false),
  ('kimi-k2-thinking', 'moonshotai/kimi-k2-thinking', NULL::varchar(160), 'Kimi K2 Thinking', 'moonshot'::"AiGatewayModelFamily", 'Explicit-reasoning open model, for algorithm design and long tool chains', 'codex'::"AiGatewayHarness", 216144, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 100, false),
  ('minimax-m3', 'minimax/minimax-m3', NULL::varchar(160), 'MiniMax M3', 'minimax'::"AiGatewayModelFamily", 'Low-cost multimodal model, for coding, computer use, and browser automation', 'codex'::"AiGatewayHarness", 512000, false, ARRAY['off','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 110, false),
  ('deepseek-v4-flash', 'deepseek/deepseek-v4-flash', NULL::varchar(160), 'DeepSeek V4 Flash', 'deepseek'::"AiGatewayModelFamily", 'Lowest-cost open model, for high-volume extraction, classification, and short answers', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 120, false),
  ('glm-5.2', 'zai/glm-5.2', NULL::varchar(160), 'GLM-5.2', 'zai'::"AiGatewayModelFamily", 'Open-weight coding model, for project-scale refactors and repo-wide work', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 130, false),
  ('kimi-k3', 'moonshotai/kimi-k3', NULL::varchar(160), 'Kimi K3', 'moonshot'::"AiGatewayModelFamily", 'Premium multimodal model, for long-horizon engineering and visual debugging', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY[]::"AiGatewayThinkingLevel"[], 'flat'::"AiGatewayToolSchemaProfile", true, 140, false),
  ('glm-5.3', 'zai/glm-5.3', NULL::varchar(160), 'GLM 5.3', 'zai'::"AiGatewayModelFamily", 'Coding model for complex software engineering and long-running agents', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','high','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 160, false),
  ('glm-5.3-flash', 'zai/glm-5.3-flash', NULL::varchar(160), 'GLM 5.3 Flash', 'zai'::"AiGatewayModelFamily", 'Multimodal coding model for visual tasks and browser workflows', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','high','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 170, false)
ON CONFLICT ("client_model_id") DO UPDATE
SET
  "gateway_id" = EXCLUDED."gateway_id",
  "label" = EXCLUDED."label",
  "family" = EXCLUDED."family",
  "description" = EXCLUDED."description",
  "recommended_harness" = EXCLUDED."recommended_harness",
  "context_window" = EXCLUDED."context_window",
  "supports_prompt_caching" = EXCLUDED."supports_prompt_caching",
  "supported_thinking_levels" = EXCLUDED."supported_thinking_levels",
  "tool_schema_profile" = EXCLUDED."tool_schema_profile",
  "sort_order" = EXCLUDED."sort_order",
  "show_more_only" = EXCLUDED."show_more_only",
  "cursor_model_id" = COALESCE("ai_gateway_models"."cursor_model_id", EXCLUDED."cursor_model_id"),
  "revision" = "ai_gateway_models"."revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE (
  "ai_gateway_models"."gateway_id",
  "ai_gateway_models"."label",
  "ai_gateway_models"."family",
  "ai_gateway_models"."description",
  "ai_gateway_models"."recommended_harness",
  "ai_gateway_models"."context_window",
  "ai_gateway_models"."supports_prompt_caching",
  "ai_gateway_models"."supported_thinking_levels",
  "ai_gateway_models"."tool_schema_profile",
  "ai_gateway_models"."sort_order",
  "ai_gateway_models"."show_more_only"
) IS DISTINCT FROM (
  EXCLUDED."gateway_id",
  EXCLUDED."label",
  EXCLUDED."family",
  EXCLUDED."description",
  EXCLUDED."recommended_harness",
  EXCLUDED."context_window",
  EXCLUDED."supports_prompt_caching",
  EXCLUDED."supported_thinking_levels",
  EXCLUDED."tool_schema_profile",
  EXCLUDED."sort_order",
  EXCLUDED."show_more_only"
) OR (
  "ai_gateway_models"."cursor_model_id" IS NULL
  AND EXCLUDED."cursor_model_id" IS NOT NULL
);

UPDATE "ai_gateway_models"
SET
  "active" = FALSE,
  "revision" = "revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
WHERE "active"
  AND "client_model_id" IN (
    'claude-sonnet-4.5'
  );
