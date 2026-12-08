-- Statistics rollups (docs/telemetry-rollups.md).
--
-- The Statistics dashboard aggregated raw transcript_turns for every view, and
-- an organization owning most of the table seq-scanned it about fifteen times
-- per page load. These tables hold the same sums per hour (turns and tool
-- counts) and per session (Most expensive runs), kept exact by the triggers
-- below in the same transaction as every turn and tool-count write.
--
-- Routing sums are unconstrained NUMERIC, like the raw SUM(...::numeric), so
-- no client value can overflow them and fail a turn write.
--
-- Nullable owner ids are stored as 0 (no row id is 0) so they can sit in a
-- unique key on PostgreSQL 14; nullable text keys carry a has_* flag so NULL
-- and '' stay distinct. The tables have no foreign keys: a cascaded delete of
-- the owner removes its turns, and the delete triggers remove the sums.

CREATE TABLE "telemetry_turn_hourly_rollups" (
    "id" BIGSERIAL NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "owner_organization_team_id" INTEGER NOT NULL,
    "owner_organization_id" INTEGER NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "provider" "TelemetryAgentProvider" NOT NULL,
    "model_key" VARCHAR(256) NOT NULL,
    "event_type" "TelemetryEventType" NOT NULL,
    "status" "TelemetryTurnStatus" NOT NULL,
    "has_provider_account_key" BOOLEAN NOT NULL,
    "provider_account_key" VARCHAR(128) NOT NULL,
    "has_provider_plan_type" BOOLEAN NOT NULL,
    "provider_plan_type" VARCHAR(64) NOT NULL,
    "ai_credits_routed" BOOLEAN NOT NULL,
    "turn_count" BIGINT NOT NULL,
    "total_cost_usd" DECIMAL(20,6) NOT NULL,
    "input_tokens" BIGINT NOT NULL,
    "output_tokens" BIGINT NOT NULL,
    "cache_read_input_tokens" BIGINT NOT NULL,
    "cache_creation_input_tokens" BIGINT NOT NULL,
    "tool_use_count" BIGINT NOT NULL,
    "auto_turn_count" BIGINT NOT NULL,
    "comparable_turn_count" BIGINT NOT NULL,
    "benchmark_cost_usd" NUMERIC NOT NULL,
    "benchmark_cost_count" BIGINT NOT NULL,
    "selected_cost_usd" NUMERIC NOT NULL,
    "selected_cost_count" BIGINT NOT NULL,
    "routing_cost_usd" NUMERIC NOT NULL,
    "routing_cost_count" BIGINT NOT NULL,
    "actual_with_auto_cost_usd" NUMERIC NOT NULL,
    "actual_with_auto_cost_count" BIGINT NOT NULL,
    "net_savings_usd" NUMERIC NOT NULL,
    "net_savings_count" BIGINT NOT NULL,
    "account_last_started_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telemetry_turn_hourly_rollups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "telemetry_turn_hourly_rollups_key" ON "telemetry_turn_hourly_rollups"(
    "owner_type", "owner_organization_id", "owner_organization_team_id", "owner_user_id",
    "hour", "created_by_user_id", "provider", "model_key", "event_type", "status",
    "has_provider_account_key", "provider_account_key", "has_provider_plan_type",
    "provider_plan_type", "ai_credits_routed");
CREATE INDEX "telemetry_turn_hourly_rollups_org_hour_idx" ON "telemetry_turn_hourly_rollups"("owner_type", "owner_organization_id", "hour");
CREATE INDEX "telemetry_turn_hourly_rollups_team_hour_idx" ON "telemetry_turn_hourly_rollups"("owner_type", "owner_organization_team_id", "hour");
CREATE INDEX "telemetry_turn_hourly_rollups_user_hour_idx" ON "telemetry_turn_hourly_rollups"("owner_type", "owner_user_id", "hour");
CREATE INDEX "telemetry_turn_hourly_rollups_author_hour_idx" ON "telemetry_turn_hourly_rollups"("created_by_user_id", "hour");

CREATE TABLE "telemetry_tool_hourly_rollups" (
    "id" BIGSERIAL NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "owner_organization_team_id" INTEGER NOT NULL,
    "owner_organization_id" INTEGER NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "event_type" "TelemetryEventType" NOT NULL,
    "status" "TelemetryTurnStatus" NOT NULL,
    "tool_category" "ToolCategory" NOT NULL,
    "tool_count" BIGINT NOT NULL,
    "row_count" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telemetry_tool_hourly_rollups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "telemetry_tool_hourly_rollups_key" ON "telemetry_tool_hourly_rollups"(
    "owner_type", "owner_organization_id", "owner_organization_team_id", "owner_user_id",
    "hour", "created_by_user_id", "event_type", "status", "tool_category");
CREATE INDEX "telemetry_tool_hourly_rollups_org_hour_idx" ON "telemetry_tool_hourly_rollups"("owner_type", "owner_organization_id", "hour");
CREATE INDEX "telemetry_tool_hourly_rollups_team_hour_idx" ON "telemetry_tool_hourly_rollups"("owner_type", "owner_organization_team_id", "hour");
CREATE INDEX "telemetry_tool_hourly_rollups_user_hour_idx" ON "telemetry_tool_hourly_rollups"("owner_type", "owner_user_id", "hour");
CREATE INDEX "telemetry_tool_hourly_rollups_author_hour_idx" ON "telemetry_tool_hourly_rollups"("created_by_user_id", "hour");

CREATE TABLE "telemetry_session_rollups" (
    "id" BIGSERIAL NOT NULL,
    "owner_type" "TelemetryOwnerType" NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "owner_organization_team_id" INTEGER NOT NULL,
    "owner_organization_id" INTEGER NOT NULL,
    "worktree_id" INTEGER NOT NULL,
    "session_key" VARCHAR(128) NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "turn_count" BIGINT NOT NULL,
    "total_cost_usd" DECIMAL(20,6) NOT NULL,
    "input_tokens" BIGINT NOT NULL,
    "output_tokens" BIGINT NOT NULL,
    "duration_ms_sum" BIGINT NOT NULL,
    "duration_ms_count" BIGINT NOT NULL,
    "first_started_at" TIMESTAMP(3) NOT NULL,
    "last_started_at" TIMESTAMP(3) NOT NULL,
    "session_rows" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telemetry_session_rollups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "telemetry_session_rollups_key" ON "telemetry_session_rollups"(
    "worktree_id", "session_key", "created_by_user_id",
    "owner_type", "owner_organization_id", "owner_organization_team_id", "owner_user_id");
CREATE INDEX "telemetry_session_rollups_org_last_idx" ON "telemetry_session_rollups"("owner_type", "owner_organization_id", "last_started_at");
CREATE INDEX "telemetry_session_rollups_team_last_idx" ON "telemetry_session_rollups"("owner_type", "owner_organization_team_id", "last_started_at");
CREATE INDEX "telemetry_session_rollups_user_last_idx" ON "telemetry_session_rollups"("owner_type", "owner_user_id", "last_started_at");
CREATE INDEX "telemetry_session_rollups_author_last_idx" ON "telemetry_session_rollups"("created_by_user_id", "last_started_at");

-- Singleton (id 1). Reads use the rollups only once backfill_completed_at is
-- set: by this migration on a database with no turns, otherwise by
-- `pnpm --filter @canopy/web run backfill:telemetry-rollups`.
CREATE TABLE "telemetry_rollup_states" (
    "id" INTEGER NOT NULL,
    "backfill_completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telemetry_rollup_states_pkey" PRIMARY KEY ("id")
);

-- Pipeline usage names each pipeline from its latest run; without this index
-- that lookup scanned pipeline_runs once per pipeline. Built before the
-- triggers below, whose locks on the turn tables last until this migration
-- commits.
CREATE INDEX "pipeline_runs_pipeline_id_started_at_idx" ON "pipeline_runs"("pipeline_id", "started_at");

-- One changed turn, signed: +1 for a row as it is now, -1 for a row as it was.
CREATE TYPE "telemetry_turn_change" AS (
    "sign" INTEGER,
    "turn_id" INTEGER,
    "owner_type" "TelemetryOwnerType",
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "started_at" TIMESTAMP(3),
    "created_by_user_id" INTEGER,
    "provider" "TelemetryAgentProvider",
    "model" TEXT,
    "event_type" "TelemetryEventType",
    "status" "TelemetryTurnStatus",
    "provider_account_key" TEXT,
    "provider_plan_type" TEXT,
    "ai_credits_routed" BOOLEAN,
    "worktree_id" INTEGER,
    "session_key" TEXT,
    "total_cost_usd" NUMERIC,
    "input_tokens" BIGINT,
    "output_tokens" BIGINT,
    "cache_read_input_tokens" BIGINT,
    "cache_creation_input_tokens" BIGINT,
    "tool_use_count" INTEGER,
    "duration_ms" INTEGER,
    "model_routing_json" JSONB
);

-- A session a statement created a rollup row for.
CREATE TYPE "telemetry_session_key" AS (
    "worktree_id" INTEGER,
    "session_key" TEXT
);

-- A JSON number as numeric, or NULL. A trigger must never fail a turn write,
-- so a non-numeric value is skipped rather than cast.
CREATE FUNCTION "telemetry_rollup_numeric"(value TEXT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN value ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$' THEN value::numeric
  END
$$;

-- Apply signed turn changes to all three rollups. Rows are written in key
-- order so concurrent writers lock them in the same order.
CREATE FUNCTION "telemetry_rollups_apply_turn_changes"(changes "telemetry_turn_change"[])
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  created_sessions telemetry_session_key[];
  worktree_lock BIGINT;
BEGIN
  IF changes IS NULL OR cardinality(changes) = 0 THEN
    RETURN;
  END IF;

  -- Hourly turn sums.
  WITH keyed AS (
    SELECT
      c.sign, c.turn_id, c.started_at,
      c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id, c.provider,
      COALESCE(c.model, 'unknown') AS model_key, c.event_type, c.status,
      c.provider_account_key IS NOT NULL AS has_provider_account_key,
      COALESCE(c.provider_account_key, '') AS provider_account_key,
      c.provider_plan_type IS NOT NULL AS has_provider_plan_type,
      COALESCE(c.provider_plan_type, '') AS provider_plan_type,
      COALESCE(c.ai_credits_routed, false) AS ai_credits_routed,
      COALESCE(c.total_cost_usd, 0) AS total_cost_usd,
      c.input_tokens, c.output_tokens, c.cache_read_input_tokens,
      c.cache_creation_input_tokens, c.tool_use_count,
      c.model_routing_json->>'selectionMode' = 'auto' AS is_auto,
      c.model_routing_json#>>'{savings,status}' = 'computed' AS is_comparable,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,benchmarkEstimatedExecutionCostUsd}') AS benchmark,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,selectedExecutionCostUsd}') AS selected,
      telemetry_rollup_numeric(c.model_routing_json->>'routingCostUsd') AS routing,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,actualWithAutoCostUsd}') AS actual,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,netEstimatedSavingsUsd}') AS net
    FROM unnest(changes) AS c
  ),
  delta AS (
    SELECT
      owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
      hour, created_by_user_id, provider, model_key, event_type, status,
      has_provider_account_key, provider_account_key, has_provider_plan_type,
      provider_plan_type, ai_credits_routed,
      SUM(sign)::bigint AS turn_count,
      SUM(sign * total_cost_usd) AS total_cost_usd,
      SUM(sign * input_tokens)::bigint AS input_tokens,
      SUM(sign * output_tokens)::bigint AS output_tokens,
      SUM(sign * cache_read_input_tokens)::bigint AS cache_read_input_tokens,
      SUM(sign * cache_creation_input_tokens)::bigint AS cache_creation_input_tokens,
      SUM(sign * tool_use_count)::bigint AS tool_use_count,
      COALESCE(SUM(sign) FILTER (WHERE is_auto), 0)::bigint AS auto_turn_count,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable), 0)::bigint AS comparable_turn_count,
      COALESCE(SUM(sign * benchmark) FILTER (WHERE is_comparable), 0) AS benchmark_cost_usd,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable AND benchmark IS NOT NULL), 0)::bigint AS benchmark_cost_count,
      COALESCE(SUM(sign * selected) FILTER (WHERE is_comparable), 0) AS selected_cost_usd,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable AND selected IS NOT NULL), 0)::bigint AS selected_cost_count,
      COALESCE(SUM(sign * routing) FILTER (WHERE is_comparable), 0) AS routing_cost_usd,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable AND routing IS NOT NULL), 0)::bigint AS routing_cost_count,
      COALESCE(SUM(sign * actual) FILTER (WHERE is_comparable), 0) AS actual_with_auto_cost_usd,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable AND actual IS NOT NULL), 0)::bigint AS actual_with_auto_cost_count,
      COALESCE(SUM(sign * net) FILTER (WHERE is_comparable), 0) AS net_savings_usd,
      COALESCE(SUM(sign) FILTER (WHERE is_comparable AND net IS NOT NULL), 0)::bigint AS net_savings_count,
      MAX(started_at) FILTER (WHERE sign > 0 AND has_provider_account_key) AS account_last_started_at
    FROM keyed
    GROUP BY owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
      hour, created_by_user_id, provider, model_key, event_type, status,
      has_provider_account_key, provider_account_key, has_provider_plan_type,
      provider_plan_type, ai_credits_routed
  )
  INSERT INTO telemetry_turn_hourly_rollups AS r (
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    hour, created_by_user_id, provider, model_key, event_type, status,
    has_provider_account_key, provider_account_key, has_provider_plan_type,
    provider_plan_type, ai_credits_routed, turn_count, total_cost_usd,
    input_tokens, output_tokens, cache_read_input_tokens,
    cache_creation_input_tokens, tool_use_count, auto_turn_count,
    comparable_turn_count, benchmark_cost_usd, benchmark_cost_count,
    selected_cost_usd, selected_cost_count, routing_cost_usd, routing_cost_count,
    actual_with_auto_cost_usd, actual_with_auto_cost_count, net_savings_usd,
    net_savings_count, account_last_started_at)
  SELECT * FROM delta d
  WHERE d.turn_count <> 0 OR d.total_cost_usd <> 0 OR d.input_tokens <> 0
    OR d.output_tokens <> 0 OR d.cache_read_input_tokens <> 0
    OR d.cache_creation_input_tokens <> 0 OR d.tool_use_count <> 0
    OR d.auto_turn_count <> 0 OR d.comparable_turn_count <> 0
    OR d.benchmark_cost_usd <> 0 OR d.benchmark_cost_count <> 0
    OR d.selected_cost_usd <> 0 OR d.selected_cost_count <> 0
    OR d.routing_cost_usd <> 0 OR d.routing_cost_count <> 0
    OR d.actual_with_auto_cost_usd <> 0 OR d.actual_with_auto_cost_count <> 0
    OR d.net_savings_usd <> 0 OR d.net_savings_count <> 0
    OR d.account_last_started_at IS NOT NULL
  ORDER BY d.owner_type, d.owner_organization_id, d.owner_organization_team_id,
    d.owner_user_id, d.hour, d.created_by_user_id, d.provider, d.model_key,
    d.event_type, d.status, d.has_provider_account_key, d.provider_account_key,
    d.has_provider_plan_type, d.provider_plan_type, d.ai_credits_routed
  ON CONFLICT (owner_type, owner_organization_id, owner_organization_team_id,
    owner_user_id, hour, created_by_user_id, provider, model_key, event_type,
    status, has_provider_account_key, provider_account_key,
    has_provider_plan_type, provider_plan_type, ai_credits_routed)
  DO UPDATE SET
    turn_count = r.turn_count + EXCLUDED.turn_count,
    total_cost_usd = r.total_cost_usd + EXCLUDED.total_cost_usd,
    input_tokens = r.input_tokens + EXCLUDED.input_tokens,
    output_tokens = r.output_tokens + EXCLUDED.output_tokens,
    cache_read_input_tokens = r.cache_read_input_tokens + EXCLUDED.cache_read_input_tokens,
    cache_creation_input_tokens = r.cache_creation_input_tokens + EXCLUDED.cache_creation_input_tokens,
    tool_use_count = r.tool_use_count + EXCLUDED.tool_use_count,
    auto_turn_count = r.auto_turn_count + EXCLUDED.auto_turn_count,
    comparable_turn_count = r.comparable_turn_count + EXCLUDED.comparable_turn_count,
    benchmark_cost_usd = r.benchmark_cost_usd + EXCLUDED.benchmark_cost_usd,
    benchmark_cost_count = r.benchmark_cost_count + EXCLUDED.benchmark_cost_count,
    selected_cost_usd = r.selected_cost_usd + EXCLUDED.selected_cost_usd,
    selected_cost_count = r.selected_cost_count + EXCLUDED.selected_cost_count,
    routing_cost_usd = r.routing_cost_usd + EXCLUDED.routing_cost_usd,
    routing_cost_count = r.routing_cost_count + EXCLUDED.routing_cost_count,
    actual_with_auto_cost_usd = r.actual_with_auto_cost_usd + EXCLUDED.actual_with_auto_cost_usd,
    actual_with_auto_cost_count = r.actual_with_auto_cost_count + EXCLUDED.actual_with_auto_cost_count,
    net_savings_usd = r.net_savings_usd + EXCLUDED.net_savings_usd,
    net_savings_count = r.net_savings_count + EXCLUDED.net_savings_count,
    account_last_started_at = GREATEST(r.account_last_started_at, EXCLUDED.account_last_started_at),
    updated_at = CURRENT_TIMESTAMP;

  -- A removed turn may have been an account row's latest; recompute it from
  -- the turns left in that key's hour. A turn whose key and start did not
  -- change nets to zero per (key, turn, start) and needs no recompute.
  WITH removed AS (
    SELECT
      c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id, c.provider,
      COALESCE(c.model, 'unknown') AS model_key, c.event_type, c.status,
      c.provider_account_key, c.provider_plan_type IS NOT NULL AS has_provider_plan_type,
      COALESCE(c.provider_plan_type, '') AS provider_plan_type,
      COALESCE(c.ai_credits_routed, false) AS ai_credits_routed,
      c.started_at
    FROM unnest(changes) AS c
    WHERE c.provider_account_key IS NOT NULL
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, c.turn_id, c.started_at
    HAVING SUM(c.sign) < 0
  )
  UPDATE telemetry_turn_hourly_rollups AS r
  SET account_last_started_at = (
    SELECT MAX(t.started_at) FROM transcript_turns t
    WHERE t.created_by_user_id = r.created_by_user_id
      AND t.started_at >= r.hour AND t.started_at < r.hour + INTERVAL '1 hour'
      AND t.owner_type = r.owner_type
      AND COALESCE(t.owner_user_id, 0) = r.owner_user_id
      AND COALESCE(t.owner_organization_team_id, 0) = r.owner_organization_team_id
      AND COALESCE(t.owner_organization_id, 0) = r.owner_organization_id
      AND t.provider = r.provider AND COALESCE(t.model, 'unknown') = r.model_key
      AND t.event_type = r.event_type AND t.status = r.status
      AND t.provider_account_key = r.provider_account_key
      AND (t.provider_plan_type IS NOT NULL) = r.has_provider_plan_type
      AND COALESCE(t.provider_plan_type, '') = r.provider_plan_type
      AND COALESCE(t.ai_credits_routed, false) = r.ai_credits_routed)
  FROM (
    SELECT owner_type, owner_user_id, owner_organization_team_id,
      owner_organization_id, hour, created_by_user_id, provider, model_key,
      event_type, status, provider_account_key, has_provider_plan_type,
      provider_plan_type, ai_credits_routed, MAX(started_at) AS removed_max
    FROM removed
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14
  ) AS k
  WHERE r.owner_type = k.owner_type AND r.owner_user_id = k.owner_user_id
    AND r.owner_organization_team_id = k.owner_organization_team_id
    AND r.owner_organization_id = k.owner_organization_id AND r.hour = k.hour
    AND r.created_by_user_id = k.created_by_user_id AND r.provider = k.provider
    AND r.model_key = k.model_key AND r.event_type = k.event_type
    AND r.status = k.status AND r.has_provider_account_key
    AND r.provider_account_key = k.provider_account_key
    AND r.has_provider_plan_type = k.has_provider_plan_type
    AND r.provider_plan_type = k.provider_plan_type
    AND r.ai_credits_routed = k.ai_credits_routed
    AND r.turn_count > 0
    AND k.removed_max >= r.account_last_started_at;

  DELETE FROM telemetry_turn_hourly_rollups AS r
  USING (
    SELECT DISTINCT c.owner_type, COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id
    FROM unnest(changes) AS c WHERE c.sign < 0
  ) AS k
  WHERE r.owner_type = k.owner_type AND r.owner_organization_id = k.owner_organization_id
    AND r.hour = k.hour AND r.created_by_user_id = k.created_by_user_id
    AND r.turn_count = 0;

  -- Session sums for Most expensive runs. The upsert reports which sessions
  -- gained a new (owner, author) row; only those can change session_rows.
  WITH keyed AS (
    SELECT
      c.sign, c.turn_id, c.started_at,
      c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      c.worktree_id, c.session_key, c.created_by_user_id,
      COALESCE(c.total_cost_usd, 0) AS total_cost_usd, c.input_tokens,
      c.output_tokens, c.duration_ms
    FROM unnest(changes) AS c
  ),
  delta AS (
    SELECT
      owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
      worktree_id, session_key, created_by_user_id,
      SUM(sign)::bigint AS turn_count,
      SUM(sign * total_cost_usd) AS total_cost_usd,
      SUM(sign * input_tokens)::bigint AS input_tokens,
      SUM(sign * output_tokens)::bigint AS output_tokens,
      COALESCE(SUM(sign * duration_ms::bigint), 0)::bigint AS duration_ms_sum,
      COALESCE(SUM(sign) FILTER (WHERE duration_ms IS NOT NULL), 0)::bigint AS duration_ms_count,
      MIN(started_at) FILTER (WHERE sign > 0) AS first_started_at,
      MAX(started_at) FILTER (WHERE sign > 0) AS last_started_at
    FROM keyed
    GROUP BY owner_type, owner_user_id, owner_organization_team_id,
      owner_organization_id, worktree_id, session_key, created_by_user_id
  ),
  upserted AS (
  INSERT INTO telemetry_session_rollups AS r (
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    worktree_id, session_key, created_by_user_id, turn_count, total_cost_usd,
    input_tokens, output_tokens, duration_ms_sum, duration_ms_count,
    first_started_at, last_started_at)
  SELECT owner_type, owner_user_id, owner_organization_team_id,
    owner_organization_id, worktree_id, session_key, created_by_user_id,
    turn_count, total_cost_usd, input_tokens, output_tokens, duration_ms_sum,
    duration_ms_count,
    -- A delta that only removes turns has no start of its own. The
    -- infinities leave LEAST/GREATEST below on the stored bounds, which the
    -- recompute then corrects.
    COALESCE(first_started_at, 'infinity'::timestamp),
    COALESCE(last_started_at, '-infinity'::timestamp)
  FROM delta d
  WHERE d.turn_count <> 0 OR d.total_cost_usd <> 0 OR d.input_tokens <> 0
    OR d.output_tokens <> 0 OR d.duration_ms_sum <> 0 OR d.duration_ms_count <> 0
    OR d.first_started_at IS NOT NULL
  ORDER BY d.worktree_id, d.session_key, d.created_by_user_id, d.owner_type,
    d.owner_organization_id, d.owner_organization_team_id, d.owner_user_id
  ON CONFLICT (worktree_id, session_key, created_by_user_id, owner_type,
    owner_organization_id, owner_organization_team_id, owner_user_id)
  DO UPDATE SET
    turn_count = r.turn_count + EXCLUDED.turn_count,
    total_cost_usd = r.total_cost_usd + EXCLUDED.total_cost_usd,
    input_tokens = r.input_tokens + EXCLUDED.input_tokens,
    output_tokens = r.output_tokens + EXCLUDED.output_tokens,
    duration_ms_sum = r.duration_ms_sum + EXCLUDED.duration_ms_sum,
    duration_ms_count = r.duration_ms_count + EXCLUDED.duration_ms_count,
    first_started_at = LEAST(r.first_started_at, EXCLUDED.first_started_at),
    last_started_at = GREATEST(r.last_started_at, EXCLUDED.last_started_at),
    updated_at = CURRENT_TIMESTAMP
  -- xmax is 0 on a row this statement inserted and nonzero on one it
  -- updated (ON CONFLICT locks the row first, even one this transaction
  -- inserted earlier). PostgreSQL doesn't document this, so the golden test
  -- runs two concurrent creators of one session and checks session_rows.
  RETURNING r.worktree_id, r.session_key, (r.xmax = 0) AS inserted
  )
  SELECT COALESCE(
    array_agg(DISTINCT ROW(u.worktree_id, u.session_key)::telemetry_session_key)
      FILTER (WHERE u.inserted),
    '{}')
  INTO created_sessions
  FROM upserted AS u;

  WITH removed AS (
    SELECT
      c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      c.worktree_id, c.session_key, c.created_by_user_id, c.started_at
    FROM unnest(changes) AS c
    GROUP BY 1, 2, 3, 4, 5, 6, 7, c.turn_id, c.started_at
    HAVING SUM(c.sign) < 0
  )
  UPDATE telemetry_session_rollups AS r
  -- Evaluated only for rows that pass the WHERE, so a session about to be
  -- deleted (no turns left) costs nothing here.
  SET first_started_at = COALESCE((
      SELECT MIN(t.started_at) FROM transcript_turns t
      WHERE t.worktree_id = r.worktree_id
        AND COALESCE(t.client_chat_id, t.external_id::text) = r.session_key
        AND t.created_by_user_id = r.created_by_user_id
        AND t.owner_type = r.owner_type
        AND COALESCE(t.owner_user_id, 0) = r.owner_user_id
        AND COALESCE(t.owner_organization_team_id, 0) = r.owner_organization_team_id
        AND COALESCE(t.owner_organization_id, 0) = r.owner_organization_id), r.first_started_at),
    last_started_at = COALESCE((
      SELECT MAX(t.started_at) FROM transcript_turns t
      WHERE t.worktree_id = r.worktree_id
        AND COALESCE(t.client_chat_id, t.external_id::text) = r.session_key
        AND t.created_by_user_id = r.created_by_user_id
        AND t.owner_type = r.owner_type
        AND COALESCE(t.owner_user_id, 0) = r.owner_user_id
        AND COALESCE(t.owner_organization_team_id, 0) = r.owner_organization_team_id
        AND COALESCE(t.owner_organization_id, 0) = r.owner_organization_id), r.last_started_at)
  FROM (
    SELECT owner_type, owner_user_id, owner_organization_team_id,
      owner_organization_id, worktree_id, session_key, created_by_user_id,
      MIN(started_at) AS removed_min, MAX(started_at) AS removed_max
    FROM removed
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ) AS k
  WHERE r.worktree_id = k.worktree_id AND r.session_key = k.session_key
    AND r.created_by_user_id = k.created_by_user_id AND r.owner_type = k.owner_type
    AND r.owner_organization_id = k.owner_organization_id
    AND r.owner_organization_team_id = k.owner_organization_team_id
    AND r.owner_user_id = k.owner_user_id
    AND r.turn_count > 0
    AND (k.removed_min <= r.first_started_at OR k.removed_max >= r.last_started_at);

  DELETE FROM telemetry_session_rollups AS r
  USING (
    SELECT DISTINCT c.worktree_id, c.session_key, c.created_by_user_id
    FROM unnest(changes) AS c WHERE c.sign < 0
  ) AS k
  WHERE r.worktree_id = k.worktree_id AND r.session_key = k.session_key
    AND r.created_by_user_id = k.created_by_user_id AND r.turn_count = 0;

  -- session_rows must never undercount: a row that claims to be its
  -- session's only row is read as the whole session. Two writers each
  -- creating a row for one session would each count only their own, so a
  -- writer that created rows locks those sessions' worktrees and recounts the
  -- sessions under the lock; the later of two creators then sees the earlier
  -- one's commit and recounts every row. Nothing else recounts, so after a
  -- removal session_rows can only be too high, which costs Most expensive
  -- runs an exact lookup and nothing else.
  --
  -- The lock is per worktree: only writers to that worktree share it, so
  -- other accounts never wait on it, and a statement holds one lock per
  -- worktree it created sessions in. The keys are single-bigint advisory
  -- keys (apart from other features' two-integer keys), taken in order.
  IF cardinality(created_sessions) > 0 THEN
    FOR worktree_lock IN
      SELECT DISTINCT hashtextextended('telemetry_session_rows:' || c.worktree_id, 0)
      FROM unnest(created_sessions) AS c
      ORDER BY 1
    LOOP
      PERFORM pg_advisory_xact_lock(worktree_lock);
    END LOOP;

    UPDATE telemetry_session_rollups AS r
    SET session_rows = x.session_rows, updated_at = CURRENT_TIMESTAMP
    FROM (
      SELECT s.worktree_id, s.session_key, COUNT(*)::int AS session_rows
      FROM telemetry_session_rollups s
      JOIN unnest(created_sessions) AS k
        ON k.worktree_id = s.worktree_id AND k.session_key = s.session_key
      GROUP BY s.worktree_id, s.session_key
    ) AS x
    WHERE r.worktree_id = x.worktree_id AND r.session_key = x.session_key
      AND r.session_rows <> x.session_rows;
  END IF;

  -- A turn that changed owner, hour, author, event type or status moves its
  -- tool counts. New turns have none yet; deleted turns are handled by the
  -- row trigger below, before their tool counts cascade away.
  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(c.sign * tc.count, c.sign, c.owner_type, c.owner_user_id,
      c.owner_organization_team_id, c.owner_organization_id, c.started_at,
      c.created_by_user_id, c.event_type, c.status, tc.tool_category)::telemetry_tool_change
    FROM unnest(changes) AS c
    JOIN transcript_turn_tool_counts tc ON tc.transcript_turn_id = c.turn_id
  ));
END;
$$;

-- One signed tool-count change, keyed by its turn's columns.
CREATE TYPE "telemetry_tool_change" AS (
    "tool_count" BIGINT,
    "row_count" INTEGER,
    "owner_type" "TelemetryOwnerType",
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,
    "started_at" TIMESTAMP(3),
    "created_by_user_id" INTEGER,
    "event_type" "TelemetryEventType",
    "status" "TelemetryTurnStatus",
    "tool_category" "ToolCategory"
);

CREATE FUNCTION "telemetry_rollups_apply_tool_deltas"(changes "telemetry_tool_change"[])
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF changes IS NULL OR cardinality(changes) = 0 THEN
    RETURN;
  END IF;

  WITH delta AS (
    SELECT
      c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id,
      c.event_type, c.status, c.tool_category,
      SUM(c.tool_count)::bigint AS tool_count,
      SUM(c.row_count)::bigint AS row_count
    FROM unnest(changes) AS c
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
  )
  INSERT INTO telemetry_tool_hourly_rollups AS r (
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    hour, created_by_user_id, event_type, status, tool_category, tool_count,
    row_count)
  SELECT * FROM delta d
  WHERE d.tool_count <> 0 OR d.row_count <> 0
  ORDER BY d.owner_type, d.owner_organization_id, d.owner_organization_team_id,
    d.owner_user_id, d.hour, d.created_by_user_id, d.event_type, d.status,
    d.tool_category
  ON CONFLICT (owner_type, owner_organization_id, owner_organization_team_id,
    owner_user_id, hour, created_by_user_id, event_type, status, tool_category)
  DO UPDATE SET
    tool_count = r.tool_count + EXCLUDED.tool_count,
    row_count = r.row_count + EXCLUDED.row_count,
    updated_at = CURRENT_TIMESTAMP;

  DELETE FROM telemetry_tool_hourly_rollups AS r
  USING (
    SELECT DISTINCT c.owner_type, COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id
    FROM unnest(changes) AS c WHERE c.row_count < 0
  ) AS k
  WHERE r.owner_type = k.owner_type AND r.owner_organization_id = k.owner_organization_id
    AND r.hour = k.hour AND r.created_by_user_id = k.created_by_user_id
    AND r.row_count = 0;
END;
$$;

-- transcript_turns statement triggers. Transition tables need one trigger
-- per event on PostgreSQL 14.
CREATE FUNCTION "telemetry_rollups_turns_inserted"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM telemetry_rollups_apply_turn_changes(ARRAY(
    SELECT ROW(1, n.id, n.owner_type, n.owner_user_id,
      n.owner_organization_team_id, n.owner_organization_id, n.started_at,
      n.created_by_user_id, n.provider, n.model, n.event_type, n.status,
      n.provider_account_key, n.provider_plan_type, n.ai_credits_routed,
      n.worktree_id, COALESCE(n.client_chat_id, n.external_id::text),
      n.total_cost_usd, n.input_tokens, n.output_tokens,
      n.cache_read_input_tokens, n.cache_creation_input_tokens,
      n.tool_use_count, n.duration_ms, n.model_routing_json)::telemetry_turn_change
    FROM new_rows n));
  RETURN NULL;
END;
$$;

CREATE FUNCTION "telemetry_rollups_turns_deleted"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM telemetry_rollups_apply_turn_changes(ARRAY(
    SELECT ROW(-1, o.id, o.owner_type, o.owner_user_id,
      o.owner_organization_team_id, o.owner_organization_id, o.started_at,
      o.created_by_user_id, o.provider, o.model, o.event_type, o.status,
      o.provider_account_key, o.provider_plan_type, o.ai_credits_routed,
      o.worktree_id, COALESCE(o.client_chat_id, o.external_id::text),
      o.total_cost_usd, o.input_tokens, o.output_tokens,
      o.cache_read_input_tokens, o.cache_creation_input_tokens,
      o.tool_use_count, o.duration_ms, o.model_routing_json)::telemetry_turn_change
    FROM old_rows o));
  RETURN NULL;
END;
$$;

-- Only turns whose rolled-up columns changed contribute, so body archiving
-- and summary writes cost one comparison and no rollup write.
CREATE FUNCTION "telemetry_rollups_turns_updated"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM telemetry_rollups_apply_turn_changes(ARRAY(
    SELECT ROW(side.sign, side.id, side.owner_type, side.owner_user_id,
      side.owner_organization_team_id, side.owner_organization_id, side.started_at,
      side.created_by_user_id, side.provider, side.model, side.event_type, side.status,
      side.provider_account_key, side.provider_plan_type, side.ai_credits_routed,
      side.worktree_id, side.session_key, side.total_cost_usd, side.input_tokens,
      side.output_tokens, side.cache_read_input_tokens,
      side.cache_creation_input_tokens, side.tool_use_count, side.duration_ms,
      side.model_routing_json)::telemetry_turn_change
    FROM old_rows o
    JOIN new_rows n ON n.id = o.id
    CROSS JOIN LATERAL (VALUES
      (-1, o.id, o.owner_type, o.owner_user_id, o.owner_organization_team_id,
       o.owner_organization_id, o.started_at, o.created_by_user_id, o.provider,
       o.model, o.event_type, o.status, o.provider_account_key,
       o.provider_plan_type, o.ai_credits_routed, o.worktree_id,
       COALESCE(o.client_chat_id, o.external_id::text), o.total_cost_usd,
       o.input_tokens, o.output_tokens, o.cache_read_input_tokens,
       o.cache_creation_input_tokens, o.tool_use_count, o.duration_ms,
       o.model_routing_json),
      (1, n.id, n.owner_type, n.owner_user_id, n.owner_organization_team_id,
       n.owner_organization_id, n.started_at, n.created_by_user_id, n.provider,
       n.model, n.event_type, n.status, n.provider_account_key,
       n.provider_plan_type, n.ai_credits_routed, n.worktree_id,
       COALESCE(n.client_chat_id, n.external_id::text), n.total_cost_usd,
       n.input_tokens, n.output_tokens, n.cache_read_input_tokens,
       n.cache_creation_input_tokens, n.tool_use_count, n.duration_ms,
       n.model_routing_json)
    ) AS side(sign, id, owner_type, owner_user_id, owner_organization_team_id,
      owner_organization_id, started_at, created_by_user_id, provider, model,
      event_type, status, provider_account_key, provider_plan_type,
      ai_credits_routed, worktree_id, session_key, total_cost_usd, input_tokens,
      output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
      tool_use_count, duration_ms, model_routing_json)
    WHERE (o.owner_type, o.owner_user_id, o.owner_organization_team_id,
        o.owner_organization_id, o.started_at, o.created_by_user_id, o.provider,
        o.model, o.event_type, o.status, o.provider_account_key,
        o.provider_plan_type, o.ai_credits_routed, o.worktree_id,
        o.client_chat_id, o.external_id, o.total_cost_usd, o.input_tokens,
        o.output_tokens, o.cache_read_input_tokens, o.cache_creation_input_tokens,
        o.tool_use_count, o.duration_ms, o.model_routing_json)
      IS DISTINCT FROM
      (n.owner_type, n.owner_user_id, n.owner_organization_team_id,
        n.owner_organization_id, n.started_at, n.created_by_user_id, n.provider,
        n.model, n.event_type, n.status, n.provider_account_key,
        n.provider_plan_type, n.ai_credits_routed, n.worktree_id,
        n.client_chat_id, n.external_id, n.total_cost_usd, n.input_tokens,
        n.output_tokens, n.cache_read_input_tokens, n.cache_creation_input_tokens,
        n.tool_use_count, n.duration_ms, n.model_routing_json)));
  RETURN NULL;
END;
$$;

-- Tool counts cascade away before a turn's statement trigger runs, so a
-- deleted turn's tool sums leave the rollup here, while they still exist.
-- That is one indexed lookup per deleted turn, plus one upsert when it had
-- tool counts: a cascade deleting a whole organization's turns pays it for
-- every turn, in the deleting transaction.
CREATE FUNCTION "telemetry_rollups_turn_deleting"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(-tc.count, -1, OLD.owner_type, OLD.owner_user_id,
      OLD.owner_organization_team_id, OLD.owner_organization_id, OLD.started_at,
      OLD.created_by_user_id, OLD.event_type, OLD.status,
      tc.tool_category)::telemetry_tool_change
    FROM transcript_turn_tool_counts tc WHERE tc.transcript_turn_id = OLD.id));
  RETURN OLD;
END;
$$;

-- transcript_turn_tool_counts statement triggers. A row whose turn is gone
-- belongs to a turn deletion, already handled before its cascade.
--
-- Each first locks its turns FOR SHARE, in id order. A concurrent update
-- that moves a turn to another owner, hour or status holds a lock this waits
-- for, so the tool counts are keyed by the turn as it is once that commits;
-- and an update that starts later waits for these counts and then moves
-- them with the turn.
CREATE FUNCTION "telemetry_rollups_tool_counts_inserted"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM transcript_turns t
  WHERE t.id IN (SELECT n.transcript_turn_id FROM new_rows n)
  ORDER BY t.id FOR SHARE;
  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(n.count, 1, t.owner_type, t.owner_user_id,
      t.owner_organization_team_id, t.owner_organization_id, t.started_at,
      t.created_by_user_id, t.event_type, t.status,
      n.tool_category)::telemetry_tool_change
    FROM new_rows n JOIN transcript_turns t ON t.id = n.transcript_turn_id));
  RETURN NULL;
END;
$$;

CREATE FUNCTION "telemetry_rollups_tool_counts_deleted"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM transcript_turns t
  WHERE t.id IN (SELECT o.transcript_turn_id FROM old_rows o)
  ORDER BY t.id FOR SHARE;
  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(-o.count, -1, t.owner_type, t.owner_user_id,
      t.owner_organization_team_id, t.owner_organization_id, t.started_at,
      t.created_by_user_id, t.event_type, t.status,
      o.tool_category)::telemetry_tool_change
    FROM old_rows o JOIN transcript_turns t ON t.id = o.transcript_turn_id));
  RETURN NULL;
END;
$$;

CREATE FUNCTION "telemetry_rollups_tool_counts_updated"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM transcript_turns t
  WHERE t.id IN (
    SELECT o.transcript_turn_id FROM old_rows o
    UNION SELECT n.transcript_turn_id FROM new_rows n)
  ORDER BY t.id FOR SHARE;
  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(side.tool_count, side.row_count, t.owner_type, t.owner_user_id,
      t.owner_organization_team_id, t.owner_organization_id, t.started_at,
      t.created_by_user_id, t.event_type, t.status,
      side.tool_category)::telemetry_tool_change
    FROM (
      SELECT -o.count::bigint AS tool_count, -1 AS row_count,
        o.transcript_turn_id, o.tool_category
      FROM old_rows o
      UNION ALL
      SELECT n.count::bigint, 1, n.transcript_turn_id, n.tool_category
      FROM new_rows n
    ) AS side
    JOIN transcript_turns t ON t.id = side.transcript_turn_id));
  RETURN NULL;
END;
$$;

CREATE TRIGGER "telemetry_rollups_turns_inserted"
  AFTER INSERT ON "transcript_turns" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_turns_inserted();
CREATE TRIGGER "telemetry_rollups_turns_updated"
  AFTER UPDATE ON "transcript_turns" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_turns_updated();
CREATE TRIGGER "telemetry_rollups_turns_deleted"
  AFTER DELETE ON "transcript_turns" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_turns_deleted();
CREATE TRIGGER "telemetry_rollups_turn_deleting"
  BEFORE DELETE ON "transcript_turns"
  FOR EACH ROW EXECUTE FUNCTION telemetry_rollups_turn_deleting();
CREATE TRIGGER "telemetry_rollups_tool_counts_inserted"
  AFTER INSERT ON "transcript_turn_tool_counts" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_tool_counts_inserted();
CREATE TRIGGER "telemetry_rollups_tool_counts_updated"
  AFTER UPDATE ON "transcript_turn_tool_counts" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_tool_counts_updated();
CREATE TRIGGER "telemetry_rollups_tool_counts_deleted"
  AFTER DELETE ON "transcript_turn_tool_counts" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_tool_counts_deleted();

-- TRUNCATE fires no row or transition-table trigger. Emptied sources mean
-- empty sums, so the rollups stay exact and ready.
CREATE FUNCTION "telemetry_rollups_turns_truncated"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE telemetry_turn_hourly_rollups, telemetry_tool_hourly_rollups,
    telemetry_session_rollups;
  RETURN NULL;
END;
$$;

CREATE FUNCTION "telemetry_rollups_tool_counts_truncated"() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE telemetry_tool_hourly_rollups;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "telemetry_rollups_turns_truncated"
  AFTER TRUNCATE ON "transcript_turns"
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_turns_truncated();
CREATE TRIGGER "telemetry_rollups_tool_counts_truncated"
  AFTER TRUNCATE ON "transcript_turn_tool_counts"
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry_rollups_tool_counts_truncated();

-- Backfill: recompute one author's hourly rollups for [range_start,
-- range_end), both on the hour, from the turns themselves. The caller holds a
-- lock that blocks turn and tool-count writes for the batch.
CREATE FUNCTION "telemetry_rollups_rebuild_author_range"(
  author_id INTEGER, range_start TIMESTAMP(3), range_end TIMESTAMP(3))
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM telemetry_turn_hourly_rollups
  WHERE created_by_user_id = author_id AND hour >= range_start AND hour < range_end;
  DELETE FROM telemetry_tool_hourly_rollups
  WHERE created_by_user_id = author_id AND hour >= range_start AND hour < range_end;

  PERFORM telemetry_rollups_apply_turn_hourly_only(ARRAY(
    SELECT ROW(1, t.id, t.owner_type, t.owner_user_id,
      t.owner_organization_team_id, t.owner_organization_id, t.started_at,
      t.created_by_user_id, t.provider, t.model, t.event_type, t.status,
      t.provider_account_key, t.provider_plan_type, t.ai_credits_routed,
      t.worktree_id, NULL, t.total_cost_usd, t.input_tokens, t.output_tokens,
      t.cache_read_input_tokens, t.cache_creation_input_tokens,
      t.tool_use_count, t.duration_ms, t.model_routing_json)::telemetry_turn_change
    FROM transcript_turns t
    WHERE t.created_by_user_id = author_id
      AND t.started_at >= range_start AND t.started_at < range_end));

  PERFORM telemetry_rollups_apply_tool_deltas(ARRAY(
    SELECT ROW(tc.count, 1, t.owner_type, t.owner_user_id,
      t.owner_organization_team_id, t.owner_organization_id, t.started_at,
      t.created_by_user_id, t.event_type, t.status,
      tc.tool_category)::telemetry_tool_change
    FROM transcript_turns t
    JOIN transcript_turn_tool_counts tc ON tc.transcript_turn_id = t.id
    WHERE t.created_by_user_id = author_id
      AND t.started_at >= range_start AND t.started_at < range_end));
END;
$$;

-- Backfill: recompute the session rollups of worktrees [first_id, last_id].
-- A worktree too large for one batch is rebuilt in buckets: the sessions
-- whose key hashes to `bucket` of `buckets`. All of a session's rows share
-- its key, so each bucket holds whole sessions.
CREATE FUNCTION "telemetry_rollups_rebuild_worktree_sessions"(
  first_id INTEGER, last_id INTEGER, bucket INTEGER, buckets INTEGER)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM telemetry_session_rollups
  WHERE worktree_id >= first_id AND worktree_id <= last_id
    AND (buckets = 1 OR (hashtext(session_key) & 2147483647) % buckets = bucket);

  INSERT INTO telemetry_session_rollups (
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    worktree_id, session_key, created_by_user_id, turn_count, total_cost_usd,
    input_tokens, output_tokens, duration_ms_sum, duration_ms_count,
    first_started_at, last_started_at, session_rows)
  SELECT
    t.owner_type, COALESCE(t.owner_user_id, 0),
    COALESCE(t.owner_organization_team_id, 0), COALESCE(t.owner_organization_id, 0),
    t.worktree_id, COALESCE(t.client_chat_id, t.external_id::text),
    t.created_by_user_id, COUNT(*), COALESCE(SUM(t.total_cost_usd), 0),
    SUM(t.input_tokens), SUM(t.output_tokens),
    COALESCE(SUM(t.duration_ms), 0), COUNT(t.duration_ms),
    MIN(t.started_at), MAX(t.started_at),
    COUNT(*) OVER (PARTITION BY t.worktree_id, COALESCE(t.client_chat_id, t.external_id::text))
  FROM transcript_turns t
  WHERE t.worktree_id >= first_id AND t.worktree_id <= last_id
    AND (buckets = 1
      OR (hashtext(COALESCE(t.client_chat_id, t.external_id::text)) & 2147483647) % buckets = bucket)
  GROUP BY 1, 2, 3, 4, 5, 6, 7;
END;
$$;

-- The hourly half of telemetry_rollups_apply_turn_changes, for rebuilds that
-- write sessions separately. Additions only, so no recompute or delete.
CREATE FUNCTION "telemetry_rollups_apply_turn_hourly_only"(changes "telemetry_turn_change"[])
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF changes IS NULL OR cardinality(changes) = 0 THEN
    RETURN;
  END IF;

  INSERT INTO telemetry_turn_hourly_rollups (
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    hour, created_by_user_id, provider, model_key, event_type, status,
    has_provider_account_key, provider_account_key, has_provider_plan_type,
    provider_plan_type, ai_credits_routed, turn_count, total_cost_usd,
    input_tokens, output_tokens, cache_read_input_tokens,
    cache_creation_input_tokens, tool_use_count, auto_turn_count,
    comparable_turn_count, benchmark_cost_usd, benchmark_cost_count,
    selected_cost_usd, selected_cost_count, routing_cost_usd, routing_cost_count,
    actual_with_auto_cost_usd, actual_with_auto_cost_count, net_savings_usd,
    net_savings_count, account_last_started_at)
  SELECT
    owner_type, owner_user_id, owner_organization_team_id, owner_organization_id,
    hour, created_by_user_id, provider, model_key, event_type, status,
    has_provider_account_key, provider_account_key, has_provider_plan_type,
    provider_plan_type, ai_credits_routed,
    COUNT(*), SUM(total_cost_usd), SUM(input_tokens), SUM(output_tokens),
    SUM(cache_read_input_tokens), SUM(cache_creation_input_tokens),
    SUM(tool_use_count),
    COUNT(*) FILTER (WHERE is_auto),
    COUNT(*) FILTER (WHERE is_comparable),
    COALESCE(SUM(benchmark) FILTER (WHERE is_comparable), 0),
    COUNT(benchmark) FILTER (WHERE is_comparable),
    COALESCE(SUM(selected) FILTER (WHERE is_comparable), 0),
    COUNT(selected) FILTER (WHERE is_comparable),
    COALESCE(SUM(routing) FILTER (WHERE is_comparable), 0),
    COUNT(routing) FILTER (WHERE is_comparable),
    COALESCE(SUM(actual) FILTER (WHERE is_comparable), 0),
    COUNT(actual) FILTER (WHERE is_comparable),
    COALESCE(SUM(net) FILTER (WHERE is_comparable), 0),
    COUNT(net) FILTER (WHERE is_comparable),
    MAX(started_at) FILTER (WHERE has_provider_account_key)
  FROM (
    SELECT
      c.started_at, c.owner_type, COALESCE(c.owner_user_id, 0) AS owner_user_id,
      COALESCE(c.owner_organization_team_id, 0) AS owner_organization_team_id,
      COALESCE(c.owner_organization_id, 0) AS owner_organization_id,
      date_trunc('hour', c.started_at) AS hour, c.created_by_user_id, c.provider,
      COALESCE(c.model, 'unknown') AS model_key, c.event_type, c.status,
      c.provider_account_key IS NOT NULL AS has_provider_account_key,
      COALESCE(c.provider_account_key, '') AS provider_account_key,
      c.provider_plan_type IS NOT NULL AS has_provider_plan_type,
      COALESCE(c.provider_plan_type, '') AS provider_plan_type,
      COALESCE(c.ai_credits_routed, false) AS ai_credits_routed,
      COALESCE(c.total_cost_usd, 0) AS total_cost_usd,
      c.input_tokens, c.output_tokens, c.cache_read_input_tokens,
      c.cache_creation_input_tokens, c.tool_use_count,
      c.model_routing_json->>'selectionMode' = 'auto' AS is_auto,
      c.model_routing_json#>>'{savings,status}' = 'computed' AS is_comparable,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,benchmarkEstimatedExecutionCostUsd}') AS benchmark,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,selectedExecutionCostUsd}') AS selected,
      telemetry_rollup_numeric(c.model_routing_json->>'routingCostUsd') AS routing,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,actualWithAutoCostUsd}') AS actual,
      telemetry_rollup_numeric(c.model_routing_json#>>'{savings,netEstimatedSavingsUsd}') AS net
    FROM unnest(changes) AS c
  ) AS k
  GROUP BY owner_type, owner_user_id, owner_organization_team_id,
    owner_organization_id, hour, created_by_user_id, provider, model_key,
    event_type, status, has_provider_account_key, provider_account_key,
    has_provider_plan_type, provider_plan_type, ai_credits_routed;
END;
$$;

-- With no turns yet, the triggers above already see every turn there will be.
INSERT INTO "telemetry_rollup_states" ("id", "backfill_completed_at")
SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM "transcript_turns") THEN NULL ELSE CURRENT_TIMESTAMP END;
