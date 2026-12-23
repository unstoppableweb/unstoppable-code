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
-- Generator-declared model families are inserted first and only when absent
-- (ON CONFLICT DO NOTHING), so every seeded row's family foreign key resolves
-- and an existing family is never changed. The operator-owned
-- requires_local_harness_support, minimum_client_catalog_version, and
-- strict_tool_schemas columns are written only when a row is inserted
-- (DEFAULT unless the seed declares a value); a conflict never touches them.
-- Applied catalog migrations must remain byte-identical so existing Prisma
-- migration checksums stay valid; this file is rewritable only until it
-- ships, after which scripts/verify-ai-gateway-model-catalog-db.mjs
-- --write-seed emits a new dated forward migration instead.
INSERT INTO "ai_gateway_model_families" (
  "key",
  "label",
  "sort_order",
  "active",
  "minimum_client_catalog_version"
) VALUES
  ('meta', 'Meta', 100, true, 8),
  ('google', 'Google', 110, true, 8),
  ('mistral', 'Mistral', 120, true, 8),
  ('nvidia', 'NVIDIA', 130, true, 8),
  ('inception', 'Inception', 140, true, 9),
  ('amazon', 'Amazon', 150, true, 9)
ON CONFLICT ("key") DO NOTHING;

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
  "show_more_only",
  "requires_local_harness_support",
  "minimum_client_catalog_version",
  "strict_tool_schemas"
) VALUES
  ('claude-fable-5.2', 'anthropic/claude-fable-5.2', 'claude-fable-5-2', 'Fable 5.2', 'anthropic', 'Most capable Claude model, for demanding reasoning and long-horizon agentic work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 10, false, DEFAULT, DEFAULT, DEFAULT),
  ('claude-fable-5.1', 'anthropic/claude-fable-5.1', 'claude-fable-5-1', 'Fable 5.1', 'anthropic', 'Most capable Claude model, for demanding reasoning and long-horizon agentic work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 15, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-opus-5.6', 'anthropic/claude-opus-5.6', 'claude-opus-5-6', 'Opus 5.6', 'anthropic', 'Highly capable Claude model, for agentic coding and professional knowledge work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 20, false, true, 11, DEFAULT),
  ('claude-opus-5', 'anthropic/claude-opus-5', 'claude-opus-5', 'Opus 5', 'anthropic', 'Highly capable Claude model, for agentic coding and professional knowledge work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 30, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-sonnet-5.6', 'anthropic/claude-sonnet-5.6', 'claude-sonnet-5-6', 'Sonnet 5.6', 'anthropic', 'Balanced Claude model, for everyday coding and tool use', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 40, false, true, 11, DEFAULT),
  ('gpt-6.1-terra', 'openai/gpt-6.1-terra', 'gpt-6.1-terra', 'GPT 6.1 Terra', 'openai', 'Balanced Codex model for everyday development', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 42, false, true, 8, DEFAULT),
  ('gpt-6-luna', 'openai/gpt-6-luna', 'gpt-6-luna', 'GPT 6 Luna', 'openai', 'Fast Codex model for focused coding tasks', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 43, false, DEFAULT, DEFAULT, DEFAULT),
  ('claude-sonnet-5', 'anthropic/claude-sonnet-5', 'claude-sonnet-5', 'Sonnet 5', 'anthropic', 'Balanced Claude model, for everyday coding and tool use', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 45, true, DEFAULT, DEFAULT, DEFAULT),
  ('gpt-6.1-sol', 'openai/gpt-6.1-sol', NULL::varchar(160), 'GPT-6.1 Sol', 'openai', 'Reasoning Codex model for complex coding, computer use, and long-running agents', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 47, false, true, 5, false),
  ('gpt-6-sol', 'openai/gpt-6-sol', NULL::varchar(160), 'GPT-6 Sol', 'openai', 'Previous-generation reasoning Codex model for complex coding and agentic workflows', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 49, true, true, 5, false),
  ('claude-haiku-5.5', 'anthropic/claude-haiku-5.5', 'claude-haiku-5-5', 'Haiku 5.5', 'anthropic', 'Fastest, lowest-cost Claude model, for high-throughput agent tasks', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 50, false, DEFAULT, DEFAULT, DEFAULT),
  ('gpt-5.6-sol', 'openai/gpt-5.6-sol', 'gpt-5.6-sol', 'GPT 5.6 Sol', 'openai', 'Reliable Codex model for complex coding work', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 50, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-fable-5', 'anthropic/claude-fable-5', 'claude-fable-5', 'Fable 5', 'anthropic', 'Previous-generation Claude model for demanding reasoning and long-horizon agentic work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 51, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-opus-4.8', 'anthropic/claude-opus-4.8', 'claude-opus-4-8', 'Opus 4.8', 'anthropic', 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 52, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-opus-4.7', 'anthropic/claude-opus-4.7', 'claude-opus-4-7', 'Opus 4.7', 'anthropic', 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 53, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-opus-4.6', 'anthropic/claude-opus-4.6', 'claude-opus-4-6', 'Opus 4.6', 'anthropic', 'Previous-generation Claude model for complex agentic and professional work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 54, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-haiku-4.5', 'anthropic/claude-haiku-4.5', 'claude-haiku-4-5', 'Haiku 4.5', 'anthropic', 'Previous-generation Claude model for fast, high-throughput agent tasks', 'claude'::"AiGatewayHarness", 200000, true, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 55, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-opus-5.5', 'anthropic/claude-opus-5.5', 'claude-opus-5-5', 'Opus 5.5', 'anthropic', 'Highly capable Claude model, for agentic coding and professional knowledge work', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 56, true, DEFAULT, DEFAULT, DEFAULT),
  ('claude-sonnet-5.5', 'anthropic/claude-sonnet-5.5', 'claude-sonnet-5-5', 'Sonnet 5.5', 'anthropic', 'Balanced Claude model, for everyday coding and tool use', 'claude'::"AiGatewayHarness", 1000000, true, ARRAY['off','low','medium','high','xhigh','max','ultra']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 57, true, DEFAULT, DEFAULT, DEFAULT),
  ('gpt-5.6-terra', 'openai/gpt-5.6-terra', 'gpt-5.6-terra', 'GPT 5.6 Terra', 'openai', 'Balanced Codex model for everyday development', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 60, true, DEFAULT, DEFAULT, DEFAULT),
  ('gpt-5.6-luna', 'openai/gpt-5.6-luna', 'gpt-5.6-luna', 'GPT 5.6 Luna', 'openai', 'Fast Codex model for focused coding tasks', 'codex'::"AiGatewayHarness", 1050000, false, ARRAY['off','low','medium','high','xhigh','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 70, true, DEFAULT, DEFAULT, DEFAULT),
  ('deepseek-v4-pro', 'deepseek/deepseek-v4-pro', NULL::varchar(160), 'DeepSeek V4 Pro', 'deepseek', 'High-capability open model, for multi-step reasoning and tool-using agents', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 90, false, DEFAULT, DEFAULT, DEFAULT),
  ('kimi-k2-thinking', 'moonshotai/kimi-k2-thinking', NULL::varchar(160), 'Kimi K2 Thinking', 'moonshot', 'Explicit-reasoning open model, for algorithm design and long tool chains', 'codex'::"AiGatewayHarness", 216144, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 100, false, DEFAULT, DEFAULT, DEFAULT),
  ('minimax-m3', 'minimax/minimax-m3', NULL::varchar(160), 'MiniMax M3', 'minimax', 'Low-cost multimodal model, for coding, computer use, and browser automation', 'codex'::"AiGatewayHarness", 512000, false, ARRAY['off','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 110, false, DEFAULT, DEFAULT, DEFAULT),
  ('minimax-m3.1-flash', 'minimax/minimax-m3.1-flash', NULL::varchar(160), 'MiniMax M3.1 Flash', 'minimax', 'Low-cost vision model for coding, tool use, and long documents', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 115, false, false, 9, DEFAULT),
  ('deepseek-v4-flash', 'deepseek/deepseek-v4-flash', NULL::varchar(160), 'DeepSeek V4 Flash', 'deepseek', 'Lowest-cost open model, for high-volume extraction, classification, and short answers', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 120, false, DEFAULT, DEFAULT, DEFAULT),
  ('glm-5.2', 'zai/glm-5.2', 'glm-5.2', 'GLM-5.2', 'zai', 'Open-weight coding model, for project-scale refactors and repo-wide work', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['off','low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 130, false, DEFAULT, DEFAULT, DEFAULT),
  ('kimi-k3', 'moonshotai/kimi-k3', 'kimi-k3', 'Kimi K3', 'moonshot', 'Premium multimodal model, for long-horizon engineering and visual debugging', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY[]::"AiGatewayThinkingLevel"[], 'flat'::"AiGatewayToolSchemaProfile", true, 140, false, DEFAULT, DEFAULT, DEFAULT),
  ('kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro', NULL::varchar(160), 'Kimi K3.1 Pro', 'moonshot', 'Reasoning and vision model for coding and long-running tasks', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 145, false, false, 9, DEFAULT),
  ('glm-5.4', 'zai/glm-5.4', NULL::varchar(160), 'GLM 5.4', 'zai', 'Z.ai''s flagship coding model, for complex software engineering and long-running agents', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 150, false, false, 9, false),
  ('glm-5.3', 'zai/glm-5.3', 'glm-5p3', 'GLM 5.3', 'zai', 'Coding model for complex software engineering and long-running agents', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','high','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 160, false, DEFAULT, DEFAULT, DEFAULT),
  ('glm-5.3-flash', 'zai/glm-5.3-flash', 'glm-5p3-flash', 'GLM 5.3 Flash', 'zai', 'Multimodal coding model for visual tasks and browser workflows', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','high','max']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 170, false, DEFAULT, DEFAULT, DEFAULT),
  ('muse-wonder-1.0', 'meta/muse-wonder-1.0', NULL::varchar(160), 'Muse Wonder', 'meta', 'Meta''s frontier model, for coding, long-running agents, and computer use', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 250, false, false, 8, true),
  ('muse-spark-open', 'meta/muse-spark-open', NULL::varchar(160), 'Muse Spark Open', 'meta', 'Meta''s open-weight reasoning model, for coding, tool use, and long-running agents', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','medium','high','xhigh']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 255, false, false, 8, false),
  ('gemini-4-carbon', 'google/gemini-4-carbon', NULL::varchar(160), 'Gemini 4 Carbon', 'google', 'Google''s strongest reasoning model, for hard multi-step coding, long-running agents, and security work', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 256, false, false, 9, false),
  ('gemini-4-neon', 'google/gemini-4-neon', NULL::varchar(160), 'Gemini 4 Neon', 'google', 'Google''s fast multimodal reasoning model, for coding, agentic workflows, and complex tasks', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 257, false, false, 9, false),
  ('gemini-4-hydrogen', 'google/gemini-4-hydrogen', NULL::varchar(160), 'Gemini 4 Hydrogen', 'google', 'Fast, lower-cost Gemini 4 model, for everyday coding and agentic workflows', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 258, false, false, 9, false),
  ('gemini-4-argon', 'google/gemini-4-argon', NULL::varchar(160), 'Gemini 4 Argon', 'google', 'Google''s multimodal reasoning model, for long-context analysis and tool-using agents', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 260, false, false, 8, false),
  ('mistral-large-4', 'mistral/mistral-large-4', NULL::varchar(160), 'Mistral Large 4', 'mistral', 'Open-weight multimodal model, for visual grounding, finance, and enterprise analysis', 'codex'::"AiGatewayHarness", 524288, false, ARRAY['off','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 270, false, false, 8, false),
  ('nemotron-3.5-super-vl', 'nvidia/nemotron-3.5-super-vl', NULL::varchar(160), 'Nemotron 3.5 Super VL', 'nvidia', 'Low-cost vision-language model, for document understanding, coding, and tool use', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['off','low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 280, false, false, 8, false),
  ('mercury-3', 'inception/mercury-3', NULL::varchar(160), 'Mercury 3', 'inception', 'Fast text reasoning model for coding and tool use', 'codex'::"AiGatewayHarness", 1000000, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", false, 290, false, false, 9, DEFAULT),
  ('ergo-1.0', 'amazon/ergo-1.0', NULL::varchar(160), 'Ergo 1.0', 'amazon', 'Amazon''s open-weight agentic coding model, for long-running software engineering tasks', 'codex'::"AiGatewayHarness", 1048576, false, ARRAY['low','medium','high']::"AiGatewayThinkingLevel"[], 'standard'::"AiGatewayToolSchemaProfile", true, 300, false, false, 9, false)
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
    'claude-sonnet-4.5',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini'
  );
