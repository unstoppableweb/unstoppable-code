-- The provider's own model id for a catalog row's `byok/` twin. Server-only.
-- Additive nullable column: old code ignores it, so this is safe under a
-- rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `ai_gateway_models` is not a member of `datastream_publication`, so no
-- manual-migrations or infrastructure Datastream change is required.

-- AlterTable
ALTER TABLE "ai_gateway_models" ADD COLUMN     "provider_model_id" VARCHAR(160);

-- Initial provider ids for the Anthropic (Claude Code) and OpenAI (Codex)
-- rows, as each provider's own API names the model: Anthropic's dated or
-- hyphenated id, OpenAI's slug. The catalog sync generator doesn't own this
-- column, so it never overwrites these; later rows get theirs through the
-- admin API or a data migration (docs/harness-model-updates.md). Fills only
-- NULL values, so an operator-set id is kept, and advances "revision" like
-- any catalog change so a stale If-Match is refused. A row that doesn't
-- exist yet is skipped.
UPDATE "ai_gateway_models" AS "model"
SET
  "provider_model_id" = "seed"."provider_model_id",
  "revision" = "model"."revision" + 1,
  "updated_at" = CURRENT_TIMESTAMP
FROM (VALUES
  ('anthropic/claude-fable-5.2', 'claude-fable-5-2'),
  ('anthropic/claude-fable-5.1', 'claude-fable-5-1'),
  ('anthropic/claude-fable-5', 'claude-fable-5'),
  ('anthropic/claude-opus-5.5', 'claude-opus-5-5'),
  ('anthropic/claude-opus-5', 'claude-opus-5'),
  ('anthropic/claude-opus-4.8', 'claude-opus-4-8'),
  ('anthropic/claude-opus-4.7', 'claude-opus-4-7'),
  ('anthropic/claude-opus-4.6', 'claude-opus-4-6'),
  ('anthropic/claude-sonnet-5.5', 'claude-sonnet-5-5'),
  ('anthropic/claude-sonnet-5', 'claude-sonnet-5'),
  ('anthropic/claude-haiku-5.5', 'claude-haiku-5-5'),
  ('anthropic/claude-haiku-4.5', 'claude-haiku-4-5-20251001'),
  ('openai/gpt-6.1-sol', 'gpt-6.1-sol'),
  ('openai/gpt-6.1-terra', 'gpt-6.1-terra'),
  ('openai/gpt-6-sol', 'gpt-6-sol'),
  ('openai/gpt-6-luna', 'gpt-6-luna'),
  ('openai/gpt-5.6-sol', 'gpt-5.6-sol'),
  ('openai/gpt-5.6-terra', 'gpt-5.6-terra'),
  ('openai/gpt-5.6-luna', 'gpt-5.6-luna')
) AS "seed" ("gateway_id", "provider_model_id")
WHERE "model"."gateway_id" = "seed"."gateway_id"
  AND "model"."provider_model_id" IS NULL;
