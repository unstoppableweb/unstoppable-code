-- Cursor IDs reconcile catalog copy with runtime discovery; they do not grant access.
-- Operator-owned metadata: future catalog syncs must preserve manual edits.
ALTER TABLE "ai_gateway_models" ADD COLUMN "cursor_model_id" VARCHAR(160);

UPDATE "ai_gateway_models" AS model
SET "cursor_model_id" = mapping.cursor_model_id,
    "revision" = model."revision" + 1,
    "updated_at" = CURRENT_TIMESTAMP
FROM (VALUES
  ('anthropic/claude-fable-5.1', 'claude-fable-5-1'),
  ('anthropic/claude-opus-5', 'claude-opus-5'),
  ('anthropic/claude-sonnet-5', 'claude-sonnet-5'),
  ('anthropic/claude-haiku-4.5', 'claude-haiku-4-5'),
  ('anthropic/claude-fable-5', 'claude-fable-5'),
  ('anthropic/claude-opus-4.8', 'claude-opus-4-8'),
  ('anthropic/claude-opus-4.7', 'claude-opus-4-7'),
  ('anthropic/claude-opus-4.6', 'claude-opus-4-6'),
  ('openai/gpt-5.6-sol', 'gpt-5.6-sol'),
  ('openai/gpt-5.6-terra', 'gpt-5.6-terra'),
  ('openai/gpt-5.6-luna', 'gpt-5.6-luna'),
  ('openai/gpt-5.5', 'gpt-5.5'),
  ('openai/gpt-5.4', 'gpt-5.4'),
  ('openai/gpt-5.4-mini', 'gpt-5.4-mini'),
  ('moonshotai/kimi-k3', 'kimi-k3'),
  ('zai/glm-5.2', 'glm-5.2')
) AS mapping(gateway_id, cursor_model_id)
WHERE model.gateway_id = mapping.gateway_id;
