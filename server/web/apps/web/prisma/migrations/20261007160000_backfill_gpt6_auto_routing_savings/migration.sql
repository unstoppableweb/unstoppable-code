-- Complete historical Auto savings that were left unpriced before GPT-6 Sol,
-- GPT-6.1 Sol, and GPT-6 Luna benchmark rates entered the routing catalog.
-- The rates and rounding mirror @canopy/protocol/model-routing at revision
-- vercel-ai-gateway:2026-09-20+openai-api:2026-09-29. This repairs only
-- derived model_routing_json; updated_at and all other columns stay intact.
WITH rates (model, input_rate, output_rate, cache_read_rate, cache_write_rate,
            long_threshold, long_input, long_output, long_read, long_write) AS (
  VALUES
    ('openai/gpt-6.1-sol', 0.000002::numeric, 0.00001::numeric, 0.0000001::numeric,
      0.0000025::numeric, 272000::numeric, 2::numeric, 1.5::numeric, 2::numeric, 2::numeric),
    ('openai/gpt-6-sol', 0.000002, 0.00001, 0.0000002,
      0.0000025, NULL, 1, 1, 1, 1),
    ('openai/gpt-6-luna', 0.0000001, 0.0000005, 0.00000001,
      0.000000125, 272000, 2, 1.5, 2, 2)
),
affected AS (
  SELECT
    t.id,
    t.model_routing_json AS routing,
    r.*,
    GREATEST(0, t.input_tokens)::numeric AS input_tokens,
    GREATEST(0, t.output_tokens)::numeric AS output_tokens,
    GREATEST(0, t.cache_read_input_tokens)::numeric AS cache_read_tokens,
    GREATEST(0, t.cache_creation_input_tokens)::numeric AS cache_write_tokens,
    t.total_cost_usd::numeric AS selected_cost,
    (t.model_routing_json ->> 'routingCostUsd')::numeric AS routing_cost,
    GREATEST(0, COALESCE((t.model_routing_json ->> 'cacheMissContextTokens')::numeric, 0)) AS cache_miss
  FROM "transcript_turns" t
  JOIN rates r ON r.model = CASE t.model_routing_json ->> 'benchmarkModelId'
    WHEN 'gpt-6.1-sol' THEN 'openai/gpt-6.1-sol'
    WHEN 'gpt-6-sol' THEN 'openai/gpt-6-sol'
    WHEN 'gpt-6-luna' THEN 'openai/gpt-6-luna'
    ELSE t.model_routing_json ->> 'benchmarkModelId'
  END
  WHERE t.model_routing_json ->> 'selectionMode' = 'auto'
    AND t.model_routing_json #>> '{savings,status}' = 'unpriced_model'
    AND t.model_routing_json ->> 'executionLane' IN ('ai_credits', 'provider_subscription')
    AND jsonb_typeof(t.model_routing_json -> 'routingCostUsd') = 'number'
    AND (
      NOT t.model_routing_json ? 'cacheMissContextTokens'
      OR jsonb_typeof(t.model_routing_json -> 'cacheMissContextTokens') = 'number'
    )
    AND t.total_cost_usd IS NOT NULL
),
adjusted AS (
  SELECT
    a.*,
    LEAST(a.cache_miss, a.cache_write_tokens) AS from_write,
    LEAST(
      GREATEST(0, a.cache_miss - a.cache_write_tokens),
      GREATEST(0, a.input_tokens - a.cache_read_tokens - a.cache_write_tokens)
    ) AS from_uncached
  FROM affected a
),
priced AS (
  SELECT
    a.id,
    a.routing,
    a.selected_cost,
    a.routing_cost,
    ROUND((
      GREATEST(0, a.input_tokens - a.cache_read_tokens - a.cache_write_tokens - a.from_uncached)
        * a.input_rate * CASE WHEN a.long_threshold IS NOT NULL AND a.input_tokens > a.long_threshold THEN a.long_input ELSE 1 END
      + a.output_tokens * a.output_rate
        * CASE WHEN a.long_threshold IS NOT NULL AND a.input_tokens > a.long_threshold THEN a.long_output ELSE 1 END
      + (a.cache_read_tokens + a.from_write + a.from_uncached) * a.cache_read_rate
        * CASE WHEN a.long_threshold IS NOT NULL AND a.input_tokens > a.long_threshold THEN a.long_read ELSE 1 END
      + (a.cache_write_tokens - a.from_write) * a.cache_write_rate
        * CASE WHEN a.long_threshold IS NOT NULL AND a.input_tokens > a.long_threshold THEN a.long_write ELSE 1 END
    ), 12) AS benchmark_cost
  FROM adjusted a
)
UPDATE "transcript_turns" AS target
SET "model_routing_json" = jsonb_set(
  p.routing,
  '{savings}',
  jsonb_build_object(
    'status', 'computed',
    'pricingRevision', 'vercel-ai-gateway:2026-09-20+openai-api:2026-09-29',
    'selectedCostBasis', CASE
      WHEN p.routing ->> 'executionLane' = 'ai_credits' THEN 'gateway_actual'
      ELSE 'api_equivalent'
    END,
    'benchmarkEstimatedExecutionCostUsd', trim_scale(p.benchmark_cost),
    'selectedExecutionCostUsd', trim_scale(ROUND(p.selected_cost, 12)),
    'actualWithAutoCostUsd', trim_scale(ROUND(p.selected_cost + p.routing_cost, 12)),
    'netEstimatedSavingsUsd', trim_scale(ROUND(p.benchmark_cost - ROUND(p.selected_cost + p.routing_cost, 12), 12))
  )
)
FROM priced p
WHERE target.id = p.id;
