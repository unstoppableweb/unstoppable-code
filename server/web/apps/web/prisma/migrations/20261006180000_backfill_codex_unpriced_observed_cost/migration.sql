-- Price Codex turns recorded before their model's OpenAI pricing shipped.
--
-- New GPT models repeatedly reached the Codex catalog before the served
-- OpenAI pricing payload listed them (GPT-5.6 Sol/Terra/Luna, GPT-6 Astra,
-- GPT-6 Sol/Luna, GPT-6.1 Sol). Desktops pricing those turns recorded observed
-- cost reason "model_not_priced": token usage was left unpriced, so
-- total_cost_usd is NULL, or holds only the web search surcharge when the
-- turn is "partially_priced".
--
-- This reproduces the desktop Codex cost calculator for every Codex catalog
-- model with published OpenAI API rates. rate_versions mirrors the history of
-- apps/web/src/lib/openai-pricing/openai-pricing.generated.json: each version
-- takes effect when its change merged to develop (UTC). A turn uses the latest
-- version in effect when it started, or the model's first version when it ran
-- before any rates were served. Rates are USD per 1M tokens; NULL cache-write
-- rates fall back to input, as in the calculator. Every listed model applies
-- the Codex Fast x2.5 multiplier to tokens only.
--
-- Service tier: web telemetry stores canonicalServiceTier only for priced and
-- partially priced turns. Partially priced rows keep their recorded tier.
-- Fully unpriced rows have no tier on record and are priced at Standard rates,
-- so a turn that actually ran in Fast mode is under-counted by the Fast
-- multiplier rather than over-counted.
--
-- The stored observed_cost_json keeps the keys web telemetry ingest persists.
-- updated_at is left unchanged, as in the Claude turn-cost backfill: this
-- repairs derived telemetry and must not delay transcript body archival.
-- Datastream: total_cost_usd and observed_cost_json are existing columns; an
-- UPDATE needs no publication change.
WITH rate_versions (
  model,
  effective_from,
  input_rate,
  cached_input_rate,
  cache_write_rate,
  output_rate,
  long_context_threshold_exclusive,
  long_input_multiplier,
  long_cached_input_multiplier,
  long_cache_write_multiplier,
  long_output_multiplier
) AS (
  VALUES
    ('gpt-5.5', TIMESTAMP '2026-06-19 17:39:23', 5::numeric, 0.5::numeric, NULL::numeric, 30::numeric, 272000::numeric, 2::numeric, 2::numeric, NULL::numeric, 1.5::numeric),
    ('gpt-5.5', TIMESTAMP '2026-08-25 07:56:54', 5, 0.5, NULL, 30, NULL, NULL, NULL, NULL, NULL),
    ('gpt-5.6-sol', TIMESTAMP '2026-07-16 14:01:53', 5, 0.5, 6.25, 30, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-sol', TIMESTAMP '2026-09-07 21:19:04', 4, 0.4, 5, 20, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-sol', TIMESTAMP '2026-09-23 01:56:28', 4, 0.4, 5, 20, NULL, NULL, NULL, NULL, NULL),
    ('gpt-5.6-terra', TIMESTAMP '2026-07-16 14:01:53', 2.5, 0.25, 3.125, 15, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-terra', TIMESTAMP '2026-07-30 18:01:36', 2, 0.2, 2.5, 12, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-terra', TIMESTAMP '2026-09-23 01:56:28', 2, 0.2, 2.5, 12, NULL, NULL, NULL, NULL, NULL),
    ('gpt-5.6-luna', TIMESTAMP '2026-07-16 14:01:53', 1, 0.1, 1.25, 6, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-luna', TIMESTAMP '2026-07-30 18:01:36', 0.2, 0.02, 0.25, 1.2, 272000, 2, 2, 2, 1.5),
    ('gpt-5.6-luna', TIMESTAMP '2026-09-23 01:56:28', 0.2, 0.02, 0.25, 1.2, NULL, NULL, NULL, NULL, NULL),
    ('gpt-6-astra', TIMESTAMP '2026-09-07 21:19:04', 10, 1, 12.5, 50, 272000, 2, 2, 2, 1.5),
    ('gpt-6-sol', TIMESTAMP '2026-09-23 01:56:28', 2, 0.2, 2.5, 10, 272000, 2, 2, 2, 1.5),
    ('gpt-6-sol', TIMESTAMP '2026-09-30 13:47:27', 2, 0.2, 2.5, 10, NULL, NULL, NULL, NULL, NULL),
    ('gpt-6-luna', TIMESTAMP '2026-09-23 01:56:28', 0.1, 0.01, 0.125, 0.5, 272000, 2, 2, 2, 1.5),
    ('gpt-6.1-sol', TIMESTAMP '2026-09-30 13:47:27', 2, 0.1, 2.5, 10, 272000, 2, 2, 2, 1.5)
),
affected AS (
  SELECT
    t.id,
    t.model,
    t.started_at,
    GREATEST(0, t.input_tokens)::numeric AS input_tokens,
    GREATEST(0, t.output_tokens)::numeric AS output_tokens,
    GREATEST(0, t.cache_read_input_tokens)::numeric AS cache_read_tokens,
    GREATEST(0, t.cache_creation_input_tokens)::numeric AS cache_creation_tokens,
    CASE
      WHEN t.observed_cost_json ->> 'status' = 'partially_priced'
        AND jsonb_typeof(t.observed_cost_json -> 'nonTokenUsd') = 'number'
        THEN (t.observed_cost_json ->> 'nonTokenUsd')::numeric
      ELSE 0
    END AS non_token_usd,
    CASE
      WHEN t.observed_cost_json ->> 'status' = 'partially_priced'
        AND t.observed_cost_json ->> 'canonicalServiceTier' = 'fast'
        THEN 'fast'
      ELSE 'standard'
    END AS canonical_service_tier
  FROM "transcript_turns" t
  WHERE t.provider = 'CODEX'
    AND t.model IN (SELECT DISTINCT model FROM rate_versions)
    AND jsonb_typeof(t.observed_cost_json) = 'object'
    AND t.observed_cost_json ->> 'reason' = 'model_not_priced'
    AND t.observed_cost_json ->> 'status' IN ('unpriced', 'partially_priced')
),
-- The latest version in effect when the turn started; otherwise the first.
rated AS (
  SELECT DISTINCT ON (a.id)
    a.*,
    v.input_rate,
    v.cached_input_rate,
    COALESCE(v.cache_write_rate, v.input_rate) AS cache_write_rate,
    v.output_rate,
    v.long_context_threshold_exclusive IS NOT NULL
      AND a.input_tokens > v.long_context_threshold_exclusive AS long_context,
    v.long_input_multiplier,
    v.long_cached_input_multiplier,
    COALESCE(v.long_cache_write_multiplier, v.long_input_multiplier)
      AS long_cache_write_multiplier,
    v.long_output_multiplier
  FROM affected a
  JOIN rate_versions v ON v.model = a.model
  ORDER BY
    a.id,
    (v.effective_from <= a.started_at) DESC,
    CASE WHEN v.effective_from <= a.started_at THEN v.effective_from END DESC,
    v.effective_from ASC
),
priced AS (
  SELECT
    r.id,
    r.non_token_usd,
    r.canonical_service_tier,
    r.long_context,
    (
      GREATEST(0, r.input_tokens - r.cache_read_tokens - r.cache_creation_tokens)
        * r.input_rate
        * CASE WHEN r.long_context THEN r.long_input_multiplier ELSE 1 END
      + r.cache_creation_tokens * r.cache_write_rate
        * CASE WHEN r.long_context THEN r.long_cache_write_multiplier ELSE 1 END
      + r.cache_read_tokens * r.cached_input_rate
        * CASE WHEN r.long_context THEN r.long_cached_input_multiplier ELSE 1 END
      + r.output_tokens * r.output_rate
        * CASE WHEN r.long_context THEN r.long_output_multiplier ELSE 1 END
    ) / 1000000
      * CASE WHEN r.canonical_service_tier = 'fast' THEN 2.5 ELSE 1 END
      AS token_usd
  FROM rated r
)
UPDATE "transcript_turns" AS target
SET
  "total_cost_usd" = ROUND(p.token_usd + p.non_token_usd, 6),
  "observed_cost_json" = jsonb_build_object(
    'status', 'priced',
    'reason', 'priced',
    'tokenUsd', trim_scale(ROUND(p.token_usd, 12)),
    'nonTokenUsd', trim_scale(ROUND(p.non_token_usd, 12)),
    'pricingBasis',
      CASE
        WHEN p.canonical_service_tier = 'fast'
          THEN 'codex_credit_adjusted_standard_equivalent'
        ELSE 'openai_api_standard'
      END,
    'contextTier', CASE WHEN p.long_context THEN 'long' ELSE 'standard' END,
    'canonicalServiceTier', p.canonical_service_tier
  )
FROM priced p
WHERE target.id = p.id;
