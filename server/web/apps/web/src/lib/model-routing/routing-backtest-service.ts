import { resolveOrgTelemetryScope } from '@/lib/teams/org-telemetry-scope';
import { createHash } from 'node:crypto';
import { safeErrorMeta } from '@canopy/backend-logging';
import {
  parseAgentTranscriptLines,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import {
  canonicalModelRoutingModelId,
  MODEL_ROUTING_BACKTEST_DAILY_RUN_LIMIT,
  MODEL_ROUTING_BACKTEST_ESTIMATED_USD_PER_TURN,
  MODEL_ROUTING_BACKTEST_FULL_MAX_TURNS,
  MODEL_ROUTING_BACKTEST_MAX_RANGE_DAYS,
  MODEL_ROUTING_BACKTEST_SAMPLE_TARGET_TURNS,
  MODEL_ROUTING_LONG_CONTEXT_THRESHOLDS_TOKENS,
  MODEL_ROUTING_MAX_RECENT_MESSAGES,
  MODEL_ROUTING_PRICING_REVISION,
  modelRoutingLongContextBandInputTokens,
  parseModelRoutingBacktestResultV1,
  priceModelRoutingUsage,
  type AutoModelRoutingRecentMessage,
  type AutoModelRoutingRequestV1,
  type ModelRoutingBacktestCreateErrorCode,
  type ModelRoutingBacktestCreateRequestV1,
  type ModelRoutingBacktestCreateResponseV1,
  type ModelRoutingBacktestEstimateV1,
  type ModelRoutingBacktestFailureCode,
  type ModelRoutingBacktestLookupResponseV1,
  type ModelRoutingBacktestMode,
  type ModelRoutingBacktestResultV1,
  type ModelRoutingBacktestScope,
  type ModelRoutingBacktestStatus,
  type ModelRoutingBacktestUnavailableReason,
  type ModelRoutingBacktestV1,
  type ModelRoutingHarness,
  type ModelRoutingUsage,
} from '@canopy/protocol/model-routing';
import { Prisma } from '../../../generated/client';
import { getBalance } from '@/lib/billing/ledger-service';
import type { LedgerOwner } from '@/lib/billing/ledger-types';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { loggerFor } from '@/lib/logger';
import {
  getModelPolicyForUser,
  isModelBlockedByPolicy,
} from '@/lib/model-policy/model-policy-service';
import { prisma } from '@/lib/prisma';
import { canEditOrg, canViewUsageStats } from '@/lib/teams/team-permissions';
import {
  requireMembership,
  resolveOrgMember,
  resolveSubTeam,
  resolveTeamMemberUserIds,
  resolveUsageStatsMinRole,
  TeamServiceError,
} from '@/lib/teams/team-service';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import { MAX_TELEMETRY_SHARE_BODY_BYTES } from '@canopy/protocol/telemetry';
import { PRIMARY_WORK_EVENT_TYPES } from '@/lib/telemetry/telemetry-rollup';
import { loadTurnBodies } from '@/lib/telemetry/transcript-body-store';
import {
  evaluateModelChoice,
  JevEvaluationError,
  JevRequestNotSentError,
  type JevClientOptions,
  type JevModelChoiceResult,
} from './jev-client';
import {
  debitModelRoutingBacktestEvaluation,
  modelRoutingEvaluationCredits,
} from './model-routing-service';
import {
  advanceBacktestChatState,
  allocateBacktestSample,
  backtestAutoExecutionCostUsd,
  backtestBaselineCostUsd,
  backtestBucketGranularity,
  backtestModelShare,
  backtestSeries,
  backtestShifts,
  backtestStratumKey,
  decideBacktestTurn,
  estimateStratumRatios,
  extrapolateBacktest,
  initialBacktestChatState,
  leadingBacktestChatState,
  type BacktestBucketStratumCost,
  type BacktestChatState,
  type BacktestReplayedTurn,
  type BacktestStratumPopulation,
} from './routing-backtest-math';
import {
  buildRoutingCandidates,
  buildRoutingState,
  capRoutingCandidates,
  eligibleRoutingModels,
  type RoutingCatalogModel,
} from './routing-request-builders';

const logger = loggerFor('model-routing-backtest');

/** Recorded on each run so historical results keep their evaluator basis. */
export const MODEL_ROUTING_BACKTEST_JEV_MODEL_VERSION = 'typesafe-ai/jev';
/** Rerunning the same range and filter within this window returns the cache. */
const CACHE_WINDOW_MS = 24 * 60 * 60_000;
/** Preceding turns replayed with each sampled turn for cache/conversation history. */
const SAMPLE_CHAT_TAIL_TURNS = 2;
/** Seeds are a third of the sample so seeds plus their tails land near target. */
const SAMPLE_SEED_TARGET = Math.ceil(
  MODEL_ROUTING_BACKTEST_SAMPLE_TARGET_TURNS / (1 + SAMPLE_CHAT_TAIL_TURNS),
);
export const BACKTEST_MAX_RUNNING_MS = 30 * 60_000;
export const BACKTEST_MAX_ATTEMPTS = 3;
export const BACKTEST_STALE_HEARTBEAT_MS = 2 * 60_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_REPLAY_CONCURRENCY = 16;
const JEV_MAX_ATTEMPTS = 4;
const JEV_BACKOFF_BASE_MS = 1_000;
const BALANCE_CHECK_EVERY_TURNS = 50;
const MAX_ERROR_LENGTH = 500;
const MAX_RANGE_MS = MODEL_ROUTING_BACKTEST_MAX_RANGE_DAYS * 24 * 60 * 60_000;
/** Stored for `internal` failures; raw exceptions stay in logs only. */
const INTERNAL_ERROR_MESSAGE = 'The estimate hit an internal error.';
const HARNESS_BY_PROVIDER: Readonly<Record<string, 'claude' | 'codex'>> = {
  CLAUDE: 'claude',
  CODEX: 'codex',
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Serialized by `teamErrorResponse` as `{ error, code }`. */
export class RoutingBacktestError extends TeamServiceError {
  constructor(
    status: number,
    readonly code: ModelRoutingBacktestCreateErrorCode | 'not_found',
    message: string,
  ) {
    super(status, message, { code });
    this.name = 'RoutingBacktestError';
  }
}

class BacktestStop extends Error {
  constructor(
    readonly failureCode: ModelRoutingBacktestFailureCode | 'released',
    message: string,
    // Carry the wrapped error so its code/stack survive into safeErrorMeta; the
    // message itself (archive key, external id) still never reaches the log.
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BacktestStop';
  }
}

// ---------------------------------------------------------------------------
// Subject and filter
// ---------------------------------------------------------------------------

type BacktestFilter =
  | { kind: 'organization'; organizationId: number; userId?: number }
  | {
      kind: 'team';
      organizationId: number;
      teamId: number;
      memberUserIds: readonly number[];
      /** One member within the team, matching the Statistics person filter. */
      userId?: number;
    }
  | {
      kind: 'user';
      userId: number;
      organizationIds: readonly number[];
      teamIds: readonly number[];
    };

export type BacktestRequester = {
  id: number;
} & Partial<BrowserFeatureFlagUser>;

interface ResolvedSubject {
  subjectKind: 'ORGANIZATION' | 'USER';
  organizationId: number | null;
  filter: BacktestFilter;
  filterScope: ModelRoutingBacktestScope | 'personal';
  filterTeamId: number | null;
  filterUserId: number | null;
  payer: LedgerOwner;
  unavailableReason: ModelRoutingBacktestUnavailableReason | null;
}

export interface BacktestRangeParams {
  startIso: string;
  endIso: string;
  scope?: 'organization' | 'team';
  teamId?: string;
  userId?: string;
}

function parseRange(params: BacktestRangeParams): { start: Date; end: Date } {
  const start = new Date(params.startIso);
  const end = new Date(params.endIso);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start.getTime() >= end.getTime()
  ) {
    throw new TeamServiceError(400, 'Invalid time range');
  }
  // Bounds the population scans, which cover the whole range before the
  // sample and full-run turn caps apply.
  if (end.getTime() - start.getTime() > MAX_RANGE_MS) {
    throw new TeamServiceError(
      400,
      `Choose a range of ${MODEL_ROUTING_BACKTEST_MAX_RANGE_DAYS} days or less`,
    );
  }
  return { start, end };
}

async function routingFeatureEnabled(
  user: BacktestRequester,
): Promise<boolean> {
  // Mirrors Statistics: without an email there is no rollout identity, so an
  // internal caller can't bypass targeting.
  return typeof user.email === 'string' && user.email.length > 0
    ? isModelRoutingEnabledForBrowserUser({ ...user, email: user.email })
    : false;
}

async function jevBlockedByPolicy(userId: number): Promise<boolean> {
  const settings = await getModelPolicyForUser(userId);
  return isModelBlockedByPolicy(
    MODEL_ROUTING_BACKTEST_JEV_MODEL_VERSION,
    settings,
  );
}

/**
 * A profile run covers the person's own turns: private ones, plus the ones
 * they authored in orgs and teams they still belong to. They're paying and
 * the prompts are theirs, so no admin gate applies, but an org that turned
 * transcript sync off keeps its turns out, as it does for org runs.
 */
async function userVisibilityFilter(userId: number): Promise<BacktestFilter> {
  const [orgs, teams] = await Promise.all([
    // personal-org-memberships: backtest -- User statistics deliberately roll up every authorized organization.
    prisma.organizationUser.findMany({
      where: { userId },
      select: { organizationId: true },
    }),
    prisma.organizationTeamUser.findMany({
      where: { userId },
      select: {
        organizationTeamId: true,
        organizationTeam: { select: { organizationId: true } },
      },
    }),
  ]);
  const syncOff = new Set(
    (
      await prisma.organizationConfig.findMany({
        where: {
          organizationId: { in: orgs.map((row) => row.organizationId) },
          enforceSyncTranscripts: false,
        },
        select: { organizationId: true },
      })
    ).map((row) => row.organizationId),
  );
  return {
    kind: 'user',
    userId,
    organizationIds: orgs
      .map((row) => row.organizationId)
      .filter((id) => !syncOff.has(id)),
    teamIds: teams
      .filter((row) => !syncOff.has(row.organizationTeam.organizationId))
      .map((row) => row.organizationTeamId),
  };
}

async function resolveOrganizationSubject(
  user: BacktestRequester,
  orgExternalId: string,
  params: BacktestRangeParams,
): Promise<ResolvedSubject> {
  const membership = await requireMembership(user.id, orgExternalId);
  const telemetryScope = resolveOrgTelemetryScope(membership);
  if (telemetryScope.kind === 'owner' && telemetryScope.ownerType === 'USER') {
    if (params.scope === 'team' || params.teamId || params.userId) {
      throw new TeamServiceError(
        400,
        'Personal statistics do not support team or member filters',
      );
    }
    const minRole = await resolveUsageStatsMinRole(membership.orgId);
    if (!canViewUsageStats(membership.role, minRole))
      throw new TeamServiceError(
        403,
        'You do not have permission to view usage statistics',
      );
    const ownerUserId = membership.personalOwnerUserId;
    if (ownerUserId === null)
      throw new Error('Missing personal telemetry owner');
    const subject = await resolveUserSubject({ ...user, id: ownerUserId });
    return {
      ...subject,
      filterScope: 'personal',
      filter: {
        kind: 'user',
        userId: ownerUserId,
        organizationIds: [],
        teamIds: [],
      },
    };
  }

  const minRole = await resolveUsageStatsMinRole(membership.orgId);
  if (!canViewUsageStats(membership.role, minRole)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view usage statistics',
    );
  }

  let filter: BacktestFilter;
  let filterScope: ModelRoutingBacktestScope = 'organization';
  let filterTeamId: number | null = null;
  let filterUserId: number | null = null;
  if (params.scope === 'team') {
    if (!params.teamId) {
      throw new TeamServiceError(400, 'teamId is required for team scope');
    }
    const team = await resolveSubTeam(membership.orgId, params.teamId);
    // Statistics can narrow a team view to one person; honor it so the card
    // and the dashboard describe the same turns.
    const member = params.userId
      ? await resolveOrgMember(membership.orgId, params.userId)
      : null;
    filter = {
      kind: 'team',
      organizationId: membership.orgId,
      teamId: team.id,
      memberUserIds: await resolveTeamMemberUserIds(team.id),
      ...(member ? { userId: member.userId } : {}),
    };
    filterScope = 'team';
    filterTeamId = team.id;
    filterUserId = member?.userId ?? null;
  } else if (params.userId) {
    const member = await resolveOrgMember(membership.orgId, params.userId);
    filter = {
      kind: 'organization',
      organizationId: membership.orgId,
      userId: member.userId,
    };
    filterUserId = member.userId;
  } else {
    filter = { kind: 'organization', organizationId: membership.orgId };
  }

  let unavailableReason: ModelRoutingBacktestUnavailableReason | null = null;
  if (!(await routingFeatureEnabled(user))) {
    unavailableReason = 'feature_disabled';
  } else if (!canEditOrg(membership.role)) {
    // Anyone who can view Statistics sees cached results, but a run spends
    // the org's AI Credits and sends org transcripts to the routing service,
    // so only an admin may start one.
    unavailableReason = 'admin_required';
  } else if (await jevBlockedByPolicy(user.id)) {
    unavailableReason = 'policy_blocked';
  } else {
    const config = await prisma.organizationConfig.findUnique({
      where: { organizationId: membership.orgId },
      select: { enforceSyncTranscripts: true },
    });
    if (config?.enforceSyncTranscripts === false) {
      unavailableReason = 'transcripts_disabled';
    }
  }
  return {
    subjectKind: 'ORGANIZATION',
    organizationId: membership.orgId,
    filter,
    filterScope,
    filterTeamId,
    filterUserId,
    payer: { organizationId: membership.orgId },
    unavailableReason,
  };
}

async function resolveUserSubject(
  user: BacktestRequester,
): Promise<ResolvedSubject> {
  let unavailableReason: ModelRoutingBacktestUnavailableReason | null = null;
  if (!(await routingFeatureEnabled(user))) {
    unavailableReason = 'feature_disabled';
  } else if (await jevBlockedByPolicy(user.id)) {
    unavailableReason = 'policy_blocked';
  }
  return {
    subjectKind: 'USER',
    organizationId: null,
    filter: await userVisibilityFilter(user.id),
    filterScope: 'user',
    filterTeamId: null,
    filterUserId: user.id,
    payer: { userId: user.id },
    unavailableReason,
  };
}

/** Owner-visibility predicate over `transcript_turns` aliased `t`. */
function filterPredicate(filter: BacktestFilter, alias: string): Prisma.Sql {
  const t = Prisma.raw(`${alias}.`);
  switch (filter.kind) {
    case 'organization': {
      // Every turn visible to the org: organization scope or any of its team
      // scopes. Members' private (USER-owned) turns are never eligible.
      const visible = Prisma.sql`(
        (${t}owner_type = 'ORGANIZATION' AND ${t}owner_organization_id = ${filter.organizationId})
        OR (${t}owner_type = 'TEAM' AND ${t}owner_organization_team_id IN (
          SELECT ot.id FROM organization_teams ot WHERE ot.organization_id = ${filter.organizationId}
        ))
      )`;
      return filter.userId === undefined
        ? visible
        : Prisma.sql`${visible} AND ${t}created_by_user_id = ${filter.userId}`;
    }
    case 'team': {
      if (filter.memberUserIds.length === 0) return Prisma.sql`FALSE`;
      const person =
        filter.userId === undefined
          ? Prisma.empty
          : Prisma.sql`${t}created_by_user_id = ${filter.userId} AND `;
      return Prisma.sql`${person}${t}created_by_user_id IN (${Prisma.join([
        ...filter.memberUserIds,
      ])}) AND (
        (${t}owner_type = 'ORGANIZATION' AND ${t}owner_organization_id = ${filter.organizationId})
        OR (${t}owner_type = 'TEAM' AND ${t}owner_organization_team_id = ${filter.teamId})
      )`;
    }
    case 'user': {
      // The user's own turns, including private ones, restricted to orgs and
      // teams they still belong to (authorship is not access).
      const orgArm =
        filter.organizationIds.length === 0
          ? Prisma.sql`FALSE`
          : Prisma.sql`${t}owner_type = 'ORGANIZATION' AND ${t}owner_organization_id IN (${Prisma.join(
              [...filter.organizationIds],
            )})`;
      const teamArm =
        filter.teamIds.length === 0
          ? Prisma.sql`FALSE`
          : Prisma.sql`${t}owner_type = 'TEAM' AND ${t}owner_organization_team_id IN (${Prisma.join(
              [...filter.teamIds],
            )})`;
      return Prisma.sql`${t}created_by_user_id = ${filter.userId} AND (
        ${t}owner_type = 'USER' OR (${orgArm}) OR (${teamArm})
      )`;
    }
  }
}

/** Primary-work Claude/Codex turns in range: the backtest population. */
function populationPredicate(
  filter: BacktestFilter,
  start: Date,
  end: Date,
  alias = 't',
): Prisma.Sql {
  const t = Prisma.raw(`${alias}.`);
  return Prisma.sql`(${filterPredicate(filter, alias)})
    AND ${t}started_at >= ${start} AND ${t}started_at < ${end}
    AND ${t}provider::text IN ('CLAUDE', 'CODEX')
    AND ${t}event_type::text IN (${Prisma.join([...PRIMARY_WORK_EVENT_TYPES])})`;
}

/** Population turns with a replayable body, model, and chat identity. */
function eligiblePredicate(
  filter: BacktestFilter,
  start: Date,
  end: Date,
  alias = 't',
): Prisma.Sql {
  const t = Prisma.raw(`${alias}.`);
  return Prisma.sql`${populationPredicate(filter, start, end, alias)}
    AND ${t}model IS NOT NULL
    AND ${t}client_chat_id IS NOT NULL
    AND ${t}key_version IS NOT NULL
    AND (${t}encrypted_body IS NOT NULL OR ${t}body_archive_key IS NOT NULL)`;
}

async function countTurns(
  filter: BacktestFilter,
  start: Date,
  end: Date,
): Promise<{ coverage: number; eligible: number }> {
  const rows = await prisma.$queryRaw<
    Array<{ coverage: bigint; eligible: bigint }>
  >`
    SELECT
      count(*) AS coverage,
      count(*) FILTER (WHERE t.model IS NOT NULL
        AND t.client_chat_id IS NOT NULL
        AND t.key_version IS NOT NULL
        AND (t.encrypted_body IS NOT NULL OR t.body_archive_key IS NOT NULL)) AS eligible
    FROM transcript_turns t
    WHERE ${populationPredicate(filter, start, end)}
  `;
  return {
    coverage: Number(rows[0]?.coverage ?? 0),
    eligible: Number(rows[0]?.eligible ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Population (for extrapolation and the spend chart)
// ---------------------------------------------------------------------------

interface PopulationRow {
  bucket: Date;
  provider: string;
  model: string | null;
  long_flag: number;
  turns: bigint;
  input: bigint | null;
  output: bigint | null;
  cache_read: bigint | null;
  cache_creation: bigint | null;
  recorded_cost: Prisma.Decimal | null;
}

/** How many long-context thresholds a turn's input exceeds (its band). */
const LONG_FLAG_SQL =
  MODEL_ROUTING_LONG_CONTEXT_THRESHOLDS_TOKENS.length === 0
    ? Prisma.sql`0`
    : Prisma.join(
        MODEL_ROUTING_LONG_CONTEXT_THRESHOLDS_TOKENS.map(
          (threshold) =>
            Prisma.sql`(CASE WHEN t.input_tokens > ${threshold} THEN 1 ELSE 0 END)`,
        ),
        ' + ',
      );

async function loadPopulation(
  filter: BacktestFilter,
  start: Date,
  end: Date,
  granularity: 'day' | 'week',
): Promise<{
  strata: BacktestStratumPopulation[];
  buckets: BacktestBucketStratumCost[];
}> {
  // Long-context rates are judged per turn, so turns are grouped by which
  // side of each model's threshold they fall on before their usage is summed
  // and priced.
  const rows = await prisma.$queryRaw<PopulationRow[]>`
    SELECT
      date_trunc(${granularity}, t.started_at) AS bucket,
      t.provider::text AS provider,
      t.model AS model,
      (${LONG_FLAG_SQL})::int AS long_flag,
      count(*) AS turns,
      sum(t.input_tokens) AS input,
      sum(t.output_tokens) AS output,
      sum(t.cache_read_input_tokens) AS cache_read,
      sum(t.cache_creation_input_tokens) AS cache_creation,
      sum(t.total_cost_usd) AS recorded_cost
    FROM transcript_turns t
    WHERE ${populationPredicate(filter, start, end)}
    GROUP BY 1, 2, 3, 4
  `;
  const strata = new Map<string, BacktestStratumPopulation>();
  const buckets = new Map<string, BacktestBucketStratumCost>();
  for (const row of rows) {
    const usage: ModelRoutingUsage = {
      input: Number(row.input ?? 0),
      output: Number(row.output ?? 0),
      cacheReadInput: Number(row.cache_read ?? 0),
      cacheCreationInput: Number(row.cache_creation ?? 0),
    };
    const priced =
      row.model === null
        ? undefined
        : priceModelRoutingUsage(row.model, usage, {
            longContextInputTokens: modelRoutingLongContextBandInputTokens(
              row.long_flag,
            ),
          });
    const cost =
      priced?.status === 'priced'
        ? priced.costUsd
        : Number(row.recorded_cost ?? 0);
    const stratumKey = backtestStratumKey(row.provider, row.model);
    const stratum = strata.get(stratumKey) ?? {
      stratum: stratumKey,
      modelId:
        row.model === null
          ? 'unknown'
          : canonicalModelRoutingModelId(row.model),
      turnCount: 0,
      baselineCostUsd: 0,
    };
    stratum.turnCount += Number(row.turns);
    stratum.baselineCostUsd += cost;
    strata.set(stratumKey, stratum);
    const bucketStartIso = row.bucket.toISOString();
    const bucketKey = `${bucketStartIso}\u0000${stratumKey}`;
    const bucket = buckets.get(bucketKey) ?? {
      bucketStartIso,
      stratum: stratumKey,
      baselineCostUsd: 0,
    };
    bucket.baselineCostUsd += cost;
    buckets.set(bucketKey, bucket);
  }
  return { strata: [...strata.values()], buckets: [...buckets.values()] };
}

// ---------------------------------------------------------------------------
// Replay plan (deterministic per run, so a resumed attempt picks the same turns)
// ---------------------------------------------------------------------------

async function selectPlanTurnIds(
  filter: BacktestFilter,
  start: Date,
  end: Date,
  mode: ModelRoutingBacktestMode,
  seed: string,
): Promise<number[]> {
  if (mode === 'full') {
    const rows = await prisma.$queryRaw<Array<{ id: number }>>`
      SELECT t.id FROM transcript_turns t
      WHERE ${eligiblePredicate(filter, start, end)}
      ORDER BY t.id
      LIMIT ${MODEL_ROUTING_BACKTEST_FULL_MAX_TURNS}
    `;
    return rows.map((row) => row.id);
  }

  // Stratify by actual provider × model: proportional seed quotas with a floor.
  const groups = await prisma.$queryRaw<
    Array<{ provider: string; model: string; turns: bigint }>
  >`
    SELECT t.provider::text AS provider, t.model AS model, count(*) AS turns
    FROM transcript_turns t
    WHERE ${eligiblePredicate(filter, start, end)}
    GROUP BY 1, 2
  `;
  const counts = new Map(
    groups.map((group) => [
      `${group.provider}\u0000${group.model}`,
      Number(group.turns),
    ]),
  );
  const quotas = allocateBacktestSample(counts, SAMPLE_SEED_TARGET);
  const seedIds: number[] = [];
  for (const group of groups) {
    const quota = quotas.get(`${group.provider}\u0000${group.model}`) ?? 0;
    if (quota <= 0) continue;
    const rows = await prisma.$queryRaw<Array<{ id: number }>>`
      SELECT t.id FROM transcript_turns t
      WHERE ${eligiblePredicate(filter, start, end)}
        AND t.provider::text = ${group.provider}
        AND t.model = ${group.model}
      ORDER BY md5(t.id::text || ${seed})
      LIMIT ${quota}
    `;
    seedIds.push(...rows.map((row) => row.id));
  }
  if (seedIds.length === 0) return [];

  // Replay each seed with the chat turns just before it, so the cache
  // simulation and recent conversation have history.
  const tails = await prisma.$queryRaw<Array<{ id: number }>>`
    SELECT DISTINCT tail.id
    FROM transcript_turns s
    CROSS JOIN LATERAL (
      SELECT e.id FROM transcript_turns e
      WHERE ${eligiblePredicate(filter, start, end, 'e')}
        AND e.worktree_id = s.worktree_id
        AND e.client_chat_id = s.client_chat_id
        AND e.started_at <= s.started_at
      ORDER BY e.started_at DESC, e.id DESC
      LIMIT ${1 + SAMPLE_CHAT_TAIL_TURNS}
    ) tail
    WHERE s.id IN (${Prisma.join(seedIds)})
  `;
  return tails.map((row) => row.id).sort((left, right) => left - right);
}

function plannedTurnCountFor(
  mode: ModelRoutingBacktestMode,
  eligible: number,
): number | null {
  if (mode === 'full') {
    return eligible <= MODEL_ROUTING_BACKTEST_FULL_MAX_TURNS ? eligible : null;
  }
  return Math.min(eligible, MODEL_ROUTING_BACKTEST_SAMPLE_TARGET_TURNS);
}

function estimatedCostUsd(turns: number): number {
  return Number(
    (turns * MODEL_ROUTING_BACKTEST_ESTIMATED_USD_PER_TURN).toFixed(6),
  );
}

// ---------------------------------------------------------------------------
// Cache key, caps, serialization
// ---------------------------------------------------------------------------

function dayRounded(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function backtestCacheKey(input: {
  subject: ResolvedSubject;
  start: Date;
  end: Date;
  mode: ModelRoutingBacktestMode;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        subjectKind: input.subject.subjectKind,
        organizationId: input.subject.organizationId,
        scope: input.subject.filterScope,
        teamId: input.subject.filterTeamId,
        userId: input.subject.filterUserId,
        start: dayRounded(input.start),
        end: dayRounded(input.end),
        mode: input.mode,
        rateRevision: MODEL_ROUTING_PRICING_REVISION,
      }),
    )
    .digest('hex');
}

function capOwnerWhere(
  subject: ResolvedSubject,
): Prisma.ModelRoutingBacktestWhereInput {
  return subject.subjectKind === 'ORGANIZATION'
    ? { organizationId: subject.organizationId }
    : { subjectKind: 'USER', requestedByUserId: subject.filterUserId ?? -1 };
}

async function runsStartedToday(
  subject: ResolvedSubject,
  now: Date,
  db: Prisma.TransactionClient = prisma,
): Promise<number> {
  return db.modelRoutingBacktest.count({
    where: {
      ...capOwnerWhere(subject),
      createdAt: { gte: new Date(now.getTime() - CACHE_WINDOW_MS) },
    },
  });
}

async function findCachedBacktest(
  cacheKeys: readonly string[],
  now: Date,
  db: Prisma.TransactionClient = prisma,
): Promise<BacktestRow | null> {
  return db.modelRoutingBacktest.findFirst({
    where: {
      cacheKey: { in: [...cacheKeys] },
      createdAt: { gte: new Date(now.getTime() - CACHE_WINDOW_MS) },
      status: { in: ['QUEUED', 'RUNNING', 'SUCCEEDED'] },
    },
    orderBy: { createdAt: 'desc' },
  });
}

type BacktestRow = NonNullable<
  Awaited<ReturnType<typeof prisma.modelRoutingBacktest.findUnique>>
>;

function toStatus(status: BacktestRow['status']): ModelRoutingBacktestStatus {
  switch (status) {
    case 'QUEUED':
      return 'queued';
    case 'RUNNING':
      return 'running';
    case 'SUCCEEDED':
      return 'succeeded';
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
  }
}

const FAILURE_CODES: readonly ModelRoutingBacktestFailureCode[] = [
  'insufficient_credits',
  'policy_blocked',
  'transcripts_disabled',
  'no_eligible_turns',
  'time_limit',
  'attempt_limit',
  'internal',
];

function toFailureCode(
  value: string | null,
): ModelRoutingBacktestFailureCode | null {
  if (value === null) return null;
  return FAILURE_CODES.find((code) => code === value) ?? 'internal';
}

function toScope(value: string): ModelRoutingBacktestScope {
  return value === 'personal'
    ? 'user'
    : value === 'team' || value === 'user'
      ? value
      : 'organization';
}

async function filterForRow(row: BacktestRow): Promise<BacktestFilter> {
  if (row.subjectKind === 'USER' && row.filterScope === 'personal') {
    return {
      kind: 'user',
      userId: row.requestedByUserId,
      organizationIds: [],
      teamIds: [],
    };
  }
  if (row.subjectKind === 'USER') {
    return userVisibilityFilter(row.filterUserId ?? row.requestedByUserId);
  }
  const organizationId = row.organizationId ?? -1;
  if (row.filterScope === 'team' && row.filterTeamId !== null) {
    return {
      kind: 'team',
      organizationId,
      teamId: row.filterTeamId,
      memberUserIds: await resolveTeamMemberUserIds(row.filterTeamId),
      ...(row.filterUserId === null ? {} : { userId: row.filterUserId }),
    };
  }
  return {
    kind: 'organization',
    organizationId,
    ...(row.filterUserId === null ? {} : { userId: row.filterUserId }),
  };
}

/** Extrapolate a run's stored turns over the population in its range. */
async function computeResult(
  row: BacktestRow,
  filter: BacktestFilter,
): Promise<ModelRoutingBacktestResultV1> {
  const granularity = backtestBucketGranularity(row.rangeStart, row.rangeEnd);
  const [population, storedTurns] = await Promise.all([
    loadPopulation(filter, row.rangeStart, row.rangeEnd, granularity),
    prisma.modelRoutingBacktestTurn.findMany({
      where: { backtestId: row.id },
      select: {
        provider: true,
        actualModel: true,
        autoModel: true,
        baselineCostUsd: true,
        autoCostUsd: true,
        routingCostUsd: true,
        keptForCache: true,
        subscriptionLane: true,
      },
    }),
  ]);
  const turns: BacktestReplayedTurn[] = storedTurns.map((turn) => ({
    stratum: backtestStratumKey(turn.provider, turn.actualModel),
    actualModelId: turn.actualModel,
    autoModelId: turn.autoModel,
    baselineCostUsd: turn.baselineCostUsd.toNumber(),
    autoExecutionCostUsd: turn.autoCostUsd.toNumber(),
    routingCostUsd: turn.routingCostUsd.toNumber(),
    keptForCache: turn.keptForCache,
    subscriptionLane: turn.subscriptionLane,
  }));
  const ratios = estimateStratumRatios(
    turns,
    new Map(population.strata.map((s) => [s.stratum, s.turnCount])),
  );
  const totals = extrapolateBacktest(population.strata, ratios);
  const replayed = turns.length;
  return {
    baselineCostUsd: totals.baselineCostUsd,
    autoCostUsd: totals.autoCostUsd,
    routingCostUsd: Number(
      turns.reduce((sum, turn) => sum + turn.routingCostUsd, 0).toFixed(12),
    ),
    savingsUsd: totals.savingsUsd,
    savingsFraction:
      totals.baselineCostUsd > 0
        ? Number((totals.savingsUsd / totals.baselineCostUsd).toFixed(6))
        : 0,
    savingsLowUsd: totals.savingsLowUsd,
    savingsHighUsd: totals.savingsHighUsd,
    coverageTurnCount: population.strata.reduce(
      (sum, stratum) => sum + stratum.turnCount,
      0,
    ),
    eligibleTurnCount: row.eligibleTurnCount,
    replayedTurnCount: replayed,
    keptForCacheShare:
      replayed > 0
        ? turns.filter((turn) => turn.keptForCache).length / replayed
        : 0,
    subscriptionLaneShare:
      replayed > 0
        ? turns.filter((turn) => turn.subscriptionLane).length / replayed
        : 0,
    pricingRevision: row.rateRevision,
    bucketGranularity: granularity,
    series: backtestSeries(population.buckets, ratios),
    modelShare: backtestModelShare(turns, population.strata),
    shifts: backtestShifts(turns),
  };
}

async function serializeBacktest(
  row: BacktestRow,
): Promise<ModelRoutingBacktestV1> {
  return {
    id: row.externalId,
    subject: row.subjectKind === 'USER' ? 'user' : 'organization',
    scope: toScope(row.filterScope),
    status: toStatus(row.status),
    mode: row.mode === 'FULL' ? 'full' : 'sample',
    rangeStartIso: row.rangeStart.toISOString(),
    rangeEndIso: row.rangeEnd.toISOString(),
    createdAtIso: row.createdAt.toISOString(),
    completedAtIso: row.completedAt?.toISOString() ?? null,
    estimatedCostUsd: row.estimatedCostUsd.toNumber(),
    progress: {
      replayedTurnCount: row.replayedTurnCount,
      plannedTurnCount: row.plannedTurnCount,
    },
    failureCode: toFailureCode(row.failureCode),
    result: row.status === 'SUCCEEDED' ? await storedResult(row) : null,
  };
}

/**
 * A finished run's result as written at finalize, so a cached result is
 * stable and reads don't rescan the population. Rows finalized before the
 * result was stored fall back to recomputing.
 */
async function storedResult(
  row: BacktestRow,
): Promise<ModelRoutingBacktestResultV1> {
  return (
    parseModelRoutingBacktestResultV1(row.result) ??
    computeResult(row, await filterForRow(row))
  );
}

// ---------------------------------------------------------------------------
// Public API: lookup (estimate + cached run), create, get
// ---------------------------------------------------------------------------

async function subjectFor(
  user: BacktestRequester,
  orgExternalId: string | null,
  params: BacktestRangeParams,
): Promise<ResolvedSubject> {
  return orgExternalId === null
    ? resolveUserSubject(user)
    : resolveOrganizationSubject(user, orgExternalId, params);
}

async function estimateFor(
  subject: ResolvedSubject,
  start: Date,
  end: Date,
  now: Date,
): Promise<{
  estimate: ModelRoutingBacktestEstimateV1;
}> {
  const [counts, balance, runs] = await Promise.all([
    countTurns(subject.filter, start, end),
    getBalance(subject.payer),
    runsStartedToday(subject, now),
  ]);
  const sample = plannedTurnCountFor('sample', counts.eligible) ?? 0;
  const full = plannedTurnCountFor('full', counts.eligible);
  const sampleCostUsd = estimatedCostUsd(sample);
  return {
    estimate: {
      coverageTurnCount: counts.coverage,
      eligibleTurnCount: counts.eligible,
      plannedTurnCount: { sample, full },
      estimatedCostUsd: {
        sample: sampleCostUsd,
        full: full === null ? null : estimatedCostUsd(full),
      },
      balanceSufficient: modelRoutingEvaluationCredits(sampleCostUsd).lte(
        balance.balanceCredits,
      ),
      runsRemainingToday: Math.max(
        0,
        MODEL_ROUTING_BACKTEST_DAILY_RUN_LIMIT - runs,
      ),
    },
  };
}

/**
 * The latest run for this range and filter within the cache window, plus an
 * estimate for starting a new one. Changing the range in the UI calls this.
 */
export async function lookupRoutingBacktest(
  user: BacktestRequester,
  orgExternalId: string | null,
  params: BacktestRangeParams,
  now: Date = new Date(),
): Promise<ModelRoutingBacktestLookupResponseV1> {
  const { start, end } = parseRange(params);
  const subject = await subjectFor(user, orgExternalId, params);
  if (subject.unavailableReason === 'feature_disabled') {
    return {
      backtest: null,
      estimate: null,
      unavailableReason: 'feature_disabled',
    };
  }
  const cached = await findCachedBacktest(
    (['sample', 'full'] as const).map((mode) =>
      backtestCacheKey({ subject, start, end, mode }),
    ),
    now,
  );
  const backtest = cached ? await serializeBacktest(cached) : null;
  if (subject.unavailableReason !== null) {
    return {
      backtest,
      estimate: null,
      unavailableReason: subject.unavailableReason,
    };
  }
  const { estimate } = await estimateFor(subject, start, end, now);
  return {
    backtest,
    estimate,
    unavailableReason:
      estimate.eligibleTurnCount === 0 ? 'no_eligible_turns' : null,
  };
}

function unavailableStatus(
  reason: ModelRoutingBacktestUnavailableReason,
): number {
  switch (reason) {
    case 'feature_disabled':
      return 404;
    case 'admin_required':
      return 403;
    default:
      return 409;
  }
}

export function parseRoutingBacktestCreateRequest(
  body: unknown,
): ModelRoutingBacktestCreateRequestV1 {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new TeamServiceError(400, 'Invalid request body');
  }
  const record: Record<string, unknown> = { ...body };
  const { startIso, endIso, mode, scope, teamId, userId } = record;
  if (typeof startIso !== 'string' || typeof endIso !== 'string') {
    throw new TeamServiceError(400, 'startIso and endIso are required');
  }
  if (mode !== 'sample' && mode !== 'full') {
    throw new TeamServiceError(400, 'mode must be sample or full');
  }
  if (scope !== undefined && scope !== 'organization' && scope !== 'team') {
    throw new TeamServiceError(400, 'Invalid scope');
  }
  if (teamId !== undefined && typeof teamId !== 'string') {
    throw new TeamServiceError(400, 'Invalid teamId');
  }
  if (userId !== undefined && typeof userId !== 'string') {
    throw new TeamServiceError(400, 'Invalid userId');
  }
  return {
    startIso,
    endIso,
    mode,
    ...(scope === undefined ? {} : { scope }),
    ...(teamId === undefined ? {} : { teamId }),
    ...(userId === undefined ? {} : { userId }),
  };
}

/**
 * Validate role, flag, policy, transcripts, caps, and balance, then enqueue a
 * run. Rerunning the same range and filter within 24 hours returns the cached
 * (or in-progress) run instead, free.
 */
export async function createRoutingBacktest(
  user: BacktestRequester,
  orgExternalId: string | null,
  request: ModelRoutingBacktestCreateRequestV1,
  now: Date = new Date(),
): Promise<ModelRoutingBacktestCreateResponseV1> {
  const { start, end } = parseRange(request);
  const subject = await subjectFor(user, orgExternalId, request);
  if (subject.unavailableReason !== null) {
    throw new RoutingBacktestError(
      unavailableStatus(subject.unavailableReason),
      subject.unavailableReason,
      'Model routing estimates are unavailable here.',
    );
  }
  const cacheKey = backtestCacheKey({
    subject,
    start,
    end,
    mode: request.mode,
  });
  const cached = await findCachedBacktest([cacheKey], now);
  if (cached) {
    return { backtest: await serializeBacktest(cached), cached: true };
  }

  // A run that stopped for credits resumes on retry: its replayed turns stay
  // stored against the same row, so the worker skips (and doesn't re-bill)
  // them. A new row would sample and pay for them again.
  const resumable = await prisma.modelRoutingBacktest.findFirst({
    where: {
      cacheKey,
      createdAt: { gte: new Date(now.getTime() - CACHE_WINDOW_MS) },
      status: 'FAILED',
      failureCode: 'insufficient_credits',
    },
    orderBy: { createdAt: 'desc' },
  });
  if (resumable) {
    const remainingCost = estimatedCostUsd(
      Math.max(0, resumable.plannedTurnCount - resumable.replayedTurnCount),
    );
    const balance = await getBalance(subject.payer);
    if (
      balance.balanceCredits <= 0 ||
      modelRoutingEvaluationCredits(remainingCost).gt(balance.balanceCredits)
    ) {
      throw new RoutingBacktestError(
        402,
        'insufficient_credits',
        'Not enough AI Credits to run this estimate.',
      );
    }
    // Guarded on the paused state: a concurrent retry (or a worker that has
    // already claimed the row) must not be reset back to the queue.
    const resumed = await prisma.modelRoutingBacktest.updateMany({
      where: {
        id: resumable.id,
        status: 'FAILED',
        failureCode: 'insufficient_credits',
      },
      data: {
        status: 'QUEUED',
        failureCode: null,
        error: null,
        completedAt: null,
        lockedBy: null,
        lockedAt: null,
        lastHeartbeatAt: null,
        attemptCount: 0,
        // A fresh budget: the credits pause wasn't the run's fault.
        runningMs: 0,
      },
    });
    const requeued = await prisma.modelRoutingBacktest.findUnique({
      where: { id: resumable.id },
    });
    if (!requeued) {
      throw new RoutingBacktestError(404, 'not_found', 'Estimate not found');
    }
    if (resumed.count === 0) {
      return { backtest: await serializeBacktest(requeued), cached: true };
    }
    logger.info('model_routing_backtest.resumed', {
      backtestId: requeued.externalId,
      requestedByUserId: user.id,
      subjectKind: subject.subjectKind,
      organizationId: subject.organizationId,
    });
    return { backtest: await serializeBacktest(requeued), cached: false };
  }

  const { estimate } = await estimateFor(subject, start, end, now);
  if (estimate.eligibleTurnCount === 0) {
    throw new RoutingBacktestError(
      409,
      'no_eligible_turns',
      'There are no replayable turns in this range.',
    );
  }
  const planned =
    request.mode === 'full'
      ? estimate.plannedTurnCount.full
      : estimate.plannedTurnCount.sample;
  const cost =
    request.mode === 'full'
      ? estimate.estimatedCostUsd.full
      : estimate.estimatedCostUsd.sample;
  if (planned === null || cost === null) {
    throw new RoutingBacktestError(
      409,
      'full_mode_unavailable',
      'This range is too large to replay every turn. Use a sample.',
    );
  }
  const dailyLimit = new RoutingBacktestError(
    429,
    'daily_limit',
    'Daily estimate limit reached. Try again tomorrow.',
  );
  if (estimate.runsRemainingToday <= 0) throw dailyLimit;
  const balance = await getBalance(subject.payer);
  if (modelRoutingEvaluationCredits(cost).gt(balance.balanceCredits)) {
    throw new RoutingBacktestError(
      402,
      'insufficient_credits',
      'Not enough AI Credits to run this estimate.',
    );
  }

  // The checks above are optimistic. Serialize starts per payer and repeat
  // the cache lookup and daily cap under the lock, so a double click or two
  // admins at once share one run instead of paying twice past the cap.
  const created = await prisma.$transaction(
    async (tx): Promise<{ row: BacktestRow; cached: boolean }> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`model-routing-backtest:${payerLockKey(subject)}`}, 0))`;
      const raced = await findCachedBacktest([cacheKey], now, tx);
      if (raced) return { row: raced, cached: true };
      if (
        (await runsStartedToday(subject, now, tx)) >=
        MODEL_ROUTING_BACKTEST_DAILY_RUN_LIMIT
      ) {
        throw dailyLimit;
      }
      return {
        row: await createBacktestRow(tx, {
          user,
          subject,
          cacheKey,
          start,
          end,
          mode: request.mode,
          eligibleTurnCount: estimate.eligibleTurnCount,
          plannedTurnCount: planned,
          coverageTurnCount: estimate.coverageTurnCount,
          costUsd: cost,
        }),
        cached: false,
      };
    },
  );
  if (created.cached) {
    return { backtest: await serializeBacktest(created.row), cached: true };
  }
  const { row } = created;
  // Audit: a new processing purpose for stored transcripts. Ids only.
  logger.info('model_routing_backtest.created', {
    backtestId: row.externalId,
    requestedByUserId: user.id,
    subjectKind: subject.subjectKind,
    organizationId: subject.organizationId,
    filterScope: subject.filterScope,
    mode: request.mode,
    plannedTurnCount: planned,
    estimatedCostUsd: cost,
    rangeStart: start.toISOString(),
    rangeEnd: end.toISOString(),
  });
  return { backtest: await serializeBacktest(row), cached: false };
}

function payerLockKey(subject: ResolvedSubject): string {
  return subject.subjectKind === 'ORGANIZATION'
    ? `org:${subject.organizationId ?? -1}`
    : `user:${subject.filterUserId ?? -1}`;
}

async function createBacktestRow(
  tx: Prisma.TransactionClient,
  input: {
    user: BacktestRequester;
    subject: ResolvedSubject;
    cacheKey: string;
    start: Date;
    end: Date;
    mode: ModelRoutingBacktestMode;
    eligibleTurnCount: number;
    plannedTurnCount: number;
    coverageTurnCount: number;
    costUsd: number;
  },
): Promise<BacktestRow> {
  const { user, subject, cacheKey, start, end } = input;
  return tx.modelRoutingBacktest.create({
    data: {
      subjectKind: subject.subjectKind,
      organizationId: subject.organizationId,
      requestedByUserId: user.id,
      filterScope: subject.filterScope,
      filterTeamId: subject.filterTeamId,
      filterUserId: subject.filterUserId,
      cacheKey,
      rangeStart: start,
      rangeEnd: end,
      status: 'QUEUED',
      mode: input.mode === 'full' ? 'FULL' : 'SAMPLE',
      eligibleTurnCount: input.eligibleTurnCount,
      plannedTurnCount: input.plannedTurnCount,
      coverageTurnCount: input.coverageTurnCount,
      estimatedCostUsd: new Prisma.Decimal(input.costUsd),
      rateRevision: MODEL_ROUTING_PRICING_REVISION,
      jevModelVersion: MODEL_ROUTING_BACKTEST_JEV_MODEL_VERSION,
    },
  });
}

export async function getRoutingBacktest(
  user: BacktestRequester,
  orgExternalId: string | null,
  backtestExternalId: string,
): Promise<ModelRoutingBacktestV1> {
  const notFound = new RoutingBacktestError(
    404,
    'not_found',
    'Estimate not found',
  );
  if (!/^[0-9a-f-]{36}$/i.test(backtestExternalId)) throw notFound;
  const row = await prisma.modelRoutingBacktest.findUnique({
    where: { externalId: backtestExternalId },
  });
  if (!row) throw notFound;
  if (orgExternalId === null) {
    if (row.subjectKind !== 'USER' || row.requestedByUserId !== user.id) {
      throw notFound;
    }
  } else {
    // Re-authorize against the org on every read: role and membership may
    // have changed since the run was created.
    const membership = await requireMembership(user.id, orgExternalId);
    const minRole = await resolveUsageStatsMinRole(membership.orgId);
    if (!canViewUsageStats(membership.role, minRole)) {
      throw new TeamServiceError(
        403,
        'You do not have permission to view usage statistics',
      );
    }
    if (
      membership.isPersonal
        ? row.subjectKind !== 'USER' ||
          row.filterScope !== 'personal' ||
          row.requestedByUserId !== membership.personalOwnerUserId
        : row.subjectKind !== 'ORGANIZATION' ||
          row.organizationId !== membership.orgId
    ) {
      throw notFound;
    }
  }
  return serializeBacktest(row);
}

// ---------------------------------------------------------------------------
// Worker: lease, reclaim, replay, finalize
// ---------------------------------------------------------------------------

/**
 * Return runs with a stale heartbeat to the queue, or fail them once they
 * exhaust their attempts or running-time budget.
 */
export async function reclaimStaleRoutingBacktests(
  now: Date = new Date(),
): Promise<{ requeued: number; failed: number }> {
  const staleBefore = new Date(now.getTime() - BACKTEST_STALE_HEARTBEAT_MS);
  const stale = {
    status: 'RUNNING' as const,
    lastHeartbeatAt: { lt: staleBefore },
  };
  const timedOut = await prisma.modelRoutingBacktest.updateMany({
    where: { ...stale, runningMs: { gte: BACKTEST_MAX_RUNNING_MS } },
    data: {
      status: 'FAILED',
      failureCode: 'time_limit',
      error: 'The estimate ran out of time.',
      lockedBy: null,
      completedAt: now,
    },
  });
  const exhausted = await prisma.modelRoutingBacktest.updateMany({
    where: { ...stale, attemptCount: { gte: BACKTEST_MAX_ATTEMPTS } },
    data: {
      status: 'FAILED',
      failureCode: 'attempt_limit',
      error: 'The estimate stopped responding too many times.',
      lockedBy: null,
      completedAt: now,
    },
  });
  const requeued = await prisma.modelRoutingBacktest.updateMany({
    where: stale,
    data: { status: 'QUEUED', lockedBy: null },
  });
  return {
    requeued: requeued.count,
    failed: timedOut.count + exhausted.count,
  };
}

/** Atomically lease the oldest queued run. */
export async function claimRoutingBacktest(
  workerId: string,
): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ id: number }>>`
    UPDATE model_routing_backtests
    SET status = 'RUNNING',
        locked_by = ${workerId},
        locked_at = now(),
        last_heartbeat_at = now(),
        started_at = COALESCE(started_at, now()),
        attempt_count = attempt_count + 1,
        updated_at = now()
    WHERE id = (
      SELECT id FROM model_routing_backtests
      WHERE status = 'QUEUED'
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id
  `;
  return rows[0]?.id ?? null;
}

async function failRun(
  id: number,
  workerId: string,
  failureCode: ModelRoutingBacktestFailureCode,
  message: string,
): Promise<void> {
  await prisma.modelRoutingBacktest.updateMany({
    where: { id, status: 'RUNNING', lockedBy: workerId },
    data: {
      status: 'FAILED',
      failureCode,
      // The table is published to the warehouse, so an unexpected exception
      // (which can name hosts or queries) is logged, not stored.
      error:
        failureCode === 'internal'
          ? INTERNAL_ERROR_MESSAGE
          : message.slice(0, MAX_ERROR_LENGTH),
      lockedBy: null,
      completedAt: new Date(),
    },
  });
}

async function releaseRun(id: number, workerId: string): Promise<void> {
  await prisma.modelRoutingBacktest.updateMany({
    where: { id, status: 'RUNNING', lockedBy: workerId },
    data: { status: 'QUEUED', lockedBy: null },
  });
}

interface PlanTurn {
  id: number;
  externalId: string;
  // No `bodyArchiveKey`: it is read per window alongside the body, never off
  // the plan snapshot. Keeping it here would leave the stale pointer this
  // change removes sitting on the type for the next caller to reach for.
  keyVersion: string | null;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
  provider: 'CLAUDE' | 'CODEX' | 'OLLAMA';
  eventType: string;
  model: string | null;
  startedAt: Date;
  completedAt: Date | null;
  inputTokens: bigint;
  outputTokens: bigint;
  cacheReadInputTokens: bigint;
  cacheCreationInputTokens: bigint;
  totalCostUsd: Prisma.Decimal | null;
  aiCreditsRouted: boolean | null;
  providerAccountKey: string | null;
  worktreeId: number;
  clientChatId: string | null;
  worktree: {
    workspace: { workspaceType: 'SINGLE_REPO' | 'MULTI_REPO' | 'COWORK' };
  };
}

/**
 * Plan rows are metadata only, deliberately **without** `encryptedBody`.
 *
 * Every planned turn stays resident for the whole run (`groupBacktestChats`
 * holds them, and the lanes iterate that), so selecting the body here keeps the
 * entire encrypted transcript corpus in memory before a single turn is
 * replayed. At the `MODEL_ROUTING_BACKTEST_FULL_MAX_TURNS` cap that is ~1GB of
 * bodies, which OOM-killed the staging worker inside its 1Gi limit on every
 * attempt. The kill is silent, because SIGKILL skips `failRun`, so the run
 * only surfaced as `attempt_limit` after three reclaim cycles. Bodies are now
 * fetched a window at a time in `loadTurnPlaintextWindow` and dropped as the
 * window advances.
 */
async function loadPlanTurns(ids: readonly number[]): Promise<PlanTurn[]> {
  const turns: PlanTurn[] = [];
  for (let index = 0; index < ids.length; index += 500) {
    const chunk = await prisma.transcriptTurn.findMany({
      where: { id: { in: ids.slice(index, index + 500) } },
      select: {
        id: true,
        externalId: true,
        keyVersion: true,
        ownerType: true,
        ownerUserId: true,
        ownerOrganizationTeamId: true,
        ownerOrganizationId: true,
        provider: true,
        eventType: true,
        model: true,
        startedAt: true,
        completedAt: true,
        inputTokens: true,
        outputTokens: true,
        cacheReadInputTokens: true,
        cacheCreationInputTokens: true,
        totalCostUsd: true,
        aiCreditsRouted: true,
        providerAccountKey: true,
        worktreeId: true,
        clientChatId: true,
        worktree: {
          select: { workspace: { select: { workspaceType: true } } },
        },
      },
    });
    turns.push(...chunk);
  }
  return turns;
}

function usageOf(turn: PlanTurn): ModelRoutingUsage {
  return {
    input: Number(turn.inputTokens),
    output: Number(turn.outputTokens),
    cacheReadInput: Number(turn.cacheReadInputTokens),
    cacheCreationInput: Number(turn.cacheCreationInputTokens),
  };
}

/** Group plan turns into chats, each in `startedAt` order. */
export function groupBacktestChats<
  T extends {
    worktreeId: number;
    clientChatId: string | null;
    startedAt: Date;
    id: number;
  },
>(turns: readonly T[]): T[][] {
  const chats = new Map<string, T[]>();
  for (const turn of turns) {
    const key = `${turn.worktreeId}\u0000${turn.clientChatId ?? `turn-${turn.id}`}`;
    const chat = chats.get(key) ?? [];
    chat.push(turn);
    chats.set(key, chat);
  }
  return [...chats.values()].map((chat) =>
    chat.sort(
      (left, right) =>
        left.startedAt.getTime() - right.startedAt.getTime() ||
        left.id - right.id,
    ),
  );
}

export interface TurnContent {
  prompt: string;
  messages: AutoModelRoutingRecentMessage[];
  attachmentCounts: { files: number; images: number; documents: number };
}

function textOf(message: PersistedChatMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
    .trim();
}

/** Extract the user prompt, conversation, and attachment counts from a body. */
export function extractBacktestTurnContent(
  plaintext: string,
  provider: 'claude' | 'codex',
): TurnContent {
  const parsed = parseAgentTranscriptLines(plaintext.split('\n'), provider);
  const messages: AutoModelRoutingRecentMessage[] = [];
  const attachmentCounts = { files: 0, images: 0, documents: 0 };
  let prompt = '';
  for (const message of parsed.messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (message.parentToolUseId || message.parentBlockId) continue;
    const text = textOf(message);
    if (message.role === 'user') {
      if (prompt.length === 0 && text.length > 0) prompt = text;
      for (const block of message.blocks) {
        if (block.type === 'image') attachmentCounts.images += 1;
        if (block.type === 'file_references') {
          attachmentCounts.files += block.references.length;
        }
      }
    }
    if (text.length > 0) messages.push({ role: message.role, text });
  }
  return { prompt, messages, attachmentCounts };
}

/** The catalog fields a backtest request needs. */
export interface BacktestRoutingCatalog {
  models: readonly RoutingCatalogModel[];
  defaultModelId: string | null | undefined;
}

/**
 * The Jev request for one historical turn, built with the same helpers as live
 * Auto: in-harness candidates from today's policy-filtered catalog, the turn's
 * own prompt, and the chat's earlier conversation. Never names a current model.
 */
export function buildBacktestRoutingRequest(input: {
  requestId: string;
  harness: ModelRoutingHarness;
  actualModelId: string;
  catalog: BacktestRoutingCatalog;
  content: TurnContent | null;
  conversation: readonly AutoModelRoutingRecentMessage[];
  task: 'execute' | 'plan';
  workspace: AutoModelRoutingRequestV1['state']['mode']['workspace'];
}):
  | { ok: true; request: AutoModelRoutingRequestV1 }
  | { ok: false; fallbackReason: 'no_prompt' | 'no_eligible_models' } {
  if (!input.content || input.content.prompt.length === 0) {
    return { ok: false, fallbackReason: 'no_prompt' };
  }
  const eligible = capRoutingCandidates(
    eligibleRoutingModels(input.catalog.models, {
      capturedHarness: input.harness,
      fast: false,
    }),
    [input.catalog.defaultModelId],
  );
  const candidates = buildRoutingCandidates(
    eligible,
    input.catalog.defaultModelId,
    'ai_credits',
  );
  const actualCanonical = canonicalModelRoutingModelId(input.actualModelId);
  const fallback =
    candidates.find(
      (candidate) =>
        canonicalModelRoutingModelId(candidate.modelId) === actualCanonical,
    ) ??
    candidates.find((candidate) => candidate.isDefault === true) ??
    candidates[0];
  if (!fallback || candidates.length < 2) {
    return { ok: false, fallbackReason: 'no_eligible_models' };
  }
  return {
    ok: true,
    request: {
      schemaVersion: 1,
      requestId: input.requestId,
      surface: 'desktop',
      fallbackModelId: fallback.modelId,
      capturedHarness: input.harness,
      executionLane: 'ai_credits',
      candidates,
      state: buildRoutingState({
        prompt: input.content.prompt,
        recentMessages: input.conversation,
        attachmentCounts: input.content.attachmentCounts,
        task: input.task,
        fast: false,
        workspace: input.workspace,
      }),
    },
  };
}

/** Only the newest messages reach a request, so keep a bounded tail. */
function appendConversation(
  conversation: readonly AutoModelRoutingRecentMessage[],
  content: TurnContent,
): AutoModelRoutingRecentMessage[] {
  return [...conversation, ...content.messages].slice(
    -MODEL_ROUTING_MAX_RECENT_MESSAGES,
  );
}

/** A plan row rejoined with the body envelope fetched for its window. */
type PlanTurnWithBody = PlanTurn & {
  encryptedBody: string | null;
  bodyArchiveKey: string | null;
};

function decryptPlaintext(
  turn: PlanTurnWithBody,
  env: TelemetryEnv,
): string | null {
  if (turn.encryptedBody === null || turn.keyVersion === null) return null;
  try {
    return decryptTelemetryBody(turn.encryptedBody, turn.keyVersion, turn, env);
  } catch (error) {
    logger.warn('Backtest could not decrypt a transcript body', {
      transcriptTurnId: turn.id,
      error,
    });
    return null;
  }
}

/**
 * The number every budget here answers to: must match the worker's container
 * memory limit (1 GiB).
 */
const WORKER_MEMORY_LIMIT_BYTES = 1024 * 1024 * 1024;
/** Observed steady state of an idle worker pod, from the staging incident. */
const WORKER_IDLE_BYTES = 200 * 1024 * 1024;
/**
 * Worst-case transcript plaintext every lane may hold at once.
 *
 * The split, stated explicitly because the third term is not bounded: 384MiB
 * here plus ~200MiB idle leaves ~440MiB for archive shards, whose peak is
 * `lanes x that chat's shards` (see `ChatShardCache`). That covers the lanes
 * comfortably at the few-MiB shard sizes a real session produces, and does not
 * cover the 64MiB-per-shard worst case -- which nothing here does, by design.
 * Spending this budget instead on a smaller window would buy a little headroom
 * for that worst case while doubling envelope round trips on every run, and
 * still would not bound it.
 */
const REPLAY_BODY_BUDGET_BYTES = 384 * 1024 * 1024;

/**
 * Turns whose bodies a lane fetches at once, **derived from the budget rather
 * than picked** and from the caller's *resolved* lane count rather than the
 * default, so a caller raising `options.concurrency` shrinks the window
 * instead of raising the memory ceiling.
 *
 * A count alone does not bound memory: `MAX_TELEMETRY_SHARE_BODY_BYTES` lets a
 * single turn body be 3MiB, so 16 lanes x 25 turns would be ~2.4GiB of
 * transcript text on its own. The `x 2` is the window's transient double hold
 * -- `loadTurnPlaintextWindow` has the encrypted envelopes and their decrypted
 * plaintexts live together. It is exactly 2 and not 3 only because the caller
 * clears the previous window before fetching the next.
 */
function bodyWindowSizeFor(concurrency: number): number {
  return Math.max(
    1,
    Math.floor(
      REPLAY_BODY_BUDGET_BYTES /
        (clampReplayConcurrency(concurrency) *
          MAX_TELEMETRY_SHARE_BODY_BYTES *
          2),
    ),
  );
}

/**
 * The most lanes the body budget can cover, since a window cannot shrink below
 * a single turn. Past this point the derivation above stops bounding anything,
 * so the lane count is clamped rather than the invariant being overstated.
 * Well above `DEFAULT_REPLAY_CONCURRENCY`, so it only binds a caller that
 * passes an unusually large `options.concurrency`.
 */
const MAX_REPLAY_CONCURRENCY = Math.max(
  1,
  Math.floor(REPLAY_BODY_BUDGET_BYTES / (MAX_TELEMETRY_SHARE_BODY_BYTES * 2)),
);

function clampReplayConcurrency(concurrency: number): number {
  // Only NaN means the caller passed garbage; Infinity is just "as many as
  // you can", which is the ceiling.
  if (Number.isNaN(concurrency)) return DEFAULT_REPLAY_CONCURRENCY;
  return Math.min(MAX_REPLAY_CONCURRENCY, Math.max(1, Math.floor(concurrency)));
}

/**
 * One chat's archive shards, scoped to the lane replaying it.
 *
 * Deliberately **not** shared across lanes and deliberately **not** governed
 * by a run-wide byte gate.
 *
 * Not shared, because one chat is normally one archive object -- `objectKeyFor`
 * keys by worktree + `clientChatId` (plus a seal sequence, so a chat archived
 * in two passes can span objects), which is the same partition
 * `groupBacktestChats` uses. A lane therefore needs its own shards and never
 * another lane's, so a run-wide cache has no hits to offer while its oldest
 * entry is the longest-running lane's shard: the one still in use. Scoping to
 * the chat makes retention structural -- dropped when the chat ends -- with no
 * eviction heuristic to invert and no shared map to mutate under concurrency.
 *
 * Not gated, because an in-process semaphore over reads this coarse deadlocks.
 * A lane holds its shards for the whole chat and would re-enter the gate while
 * holding whenever a chat spans two objects; with every lane holding and
 * waiting, nothing can release. That failure is worse than the one it guards
 * against: the run heartbeat keeps renewing, so a wedged run is never reclaimed
 * as stale and never reaches `attempt_limit` -- it just hangs. See the residual
 * bound noted below.
 *
 * **Residual, stated rather than hidden:** peak archive memory is
 * `lanes x that chat's shards`, and a shard may decode to
 * `MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES` (64MiB). This is a large improvement on
 * the previous behaviour, which retained every shard the whole run ever touched
 * on top of the whole corpus of turn bodies, but it is not a hard cap. Bounding
 * it properly means bounding concurrent reads inside
 * `transcript-archive-storage` (which also holds the buffer, the utf8 string,
 * and the split array at once), not bolting a lock onto this caller.
 */
type ChatShardCache = Map<string, Promise<Map<string, string>>>;

function createChatShardCache(): ChatShardCache {
  return new Map();
}

/**
 * Fetch and decrypt the bodies for one window of plan rows. Every turn in
 * `turns` gets an entry so the caller's `has()` check never reloads the same
 * window; turns this run cannot replay map to `null` without a fetch.
 */
async function loadTurnPlaintextWindow(
  turns: readonly PlanTurn[],
  env: TelemetryEnv,
  cache: ChatShardCache,
): Promise<Map<number, string | null>> {
  const plaintexts = new Map<number, string | null>(
    turns.map((turn) => [turn.id, null]),
  );
  const replayable = turns.filter(
    (turn) =>
      HARNESS_BY_PROVIDER[turn.provider] !== undefined && turn.model !== null,
  );
  if (replayable.length === 0) return plaintexts;
  // `bodyArchiveKey` is read here with the body rather than reused from the
  // plan snapshot. The archive worker can move a hot row to GCS between
  // `loadPlanTurns` and this query, and the stale pair (null body, null key)
  // would send `loadTurnBodies` home empty: the turn would then replay with no
  // prompt and silently fall back instead of being routed.
  const envelopes = await prisma.transcriptTurn.findMany({
    where: { id: { in: replayable.map((turn) => turn.id) } },
    select: { id: true, encryptedBody: true, bodyArchiveKey: true },
  });
  const currentById = new Map(envelopes.map((row) => [row.id, row] as const));
  const rows = replayable.map((turn) => {
    const current = currentById.get(turn.id);
    return {
      ...turn,
      encryptedBody: current?.encryptedBody ?? null,
      // A row the fresh query did not return -- deleted between the plan and
      // now -- gets a null pointer too, failing closed to a no-prompt fallback.
      bodyArchiveKey: current?.bodyArchiveKey ?? null,
    };
  });
  const hydrated = await loadTurnBodies(rows, env, cache);
  for (const turn of hydrated) {
    plaintexts.set(turn.id, decryptPlaintext(turn, env));
  }
  return plaintexts;
}

function workspaceMode(
  turn: PlanTurn,
): AutoModelRoutingRequestV1['state']['mode']['workspace'] {
  switch (turn.worktree.workspace.workspaceType) {
    case 'MULTI_REPO':
      return 'multi-repo';
    case 'COWORK':
      return 'cowork';
    default:
      return 'single-repo';
  }
}

function isRateLimited(error: unknown): boolean {
  return error instanceof Error && /\(429\)/.test(error.message);
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

type JevOutcome =
  | { ok: true; result: JevModelChoiceResult }
  | { ok: false; reason: string; costUsd?: number };

async function evaluateWithBackoff(
  request: AutoModelRoutingRequestV1,
  signal: AbortSignal,
  options: JevClientOptions,
): Promise<JevOutcome> {
  let lastReason = 'unavailable';
  for (let attempt = 0; attempt < JEV_MAX_ATTEMPTS; attempt += 1) {
    if (signal.aborted) break;
    try {
      return { ok: true, result: await evaluateModelChoice(request, options) };
    } catch (error) {
      if (error instanceof JevRequestNotSentError) {
        return { ok: false, reason: 'unavailable' };
      }
      if (error instanceof JevEvaluationError) {
        return {
          ok: false,
          reason: 'invalid_answer',
          ...(error.evidence.costUsd === undefined
            ? {}
            : { costUsd: error.evidence.costUsd }),
        };
      }
      lastReason =
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
          ? 'timeout'
          : 'unavailable';
      if (!isRateLimited(error) && attempt >= 1) break;
      await sleep(JEV_BACKOFF_BASE_MS * 2 ** attempt, signal);
    }
  }
  return { ok: false, reason: lastReason };
}

function backtestUsageRequestId(
  backtestExternalId: string,
  transcriptTurnId: number,
): string {
  return `jevbt:${createHash('sha256')
    .update(`${backtestExternalId}:${transcriptTurnId}`)
    .digest('hex')
    .slice(0, 48)}`;
}

export interface RunRoutingBacktestOptions {
  workerId: string;
  signal: AbortSignal;
  env?: TelemetryEnv;
  jev?: JevClientOptions;
  concurrency?: number;
  now?: () => number;
}

interface StoredTurn {
  transcriptTurnId: number;
  autoModel: string;
}

/**
 * Replay one leased run to completion, failure, or release. Resumable: turns
 * already written are not re-evaluated or re-billed.
 */
export async function runRoutingBacktest(
  id: number,
  options: RunRoutingBacktestOptions,
): Promise<'succeeded' | 'failed' | 'released'> {
  const now = options.now ?? (() => Date.now());
  const row = await prisma.modelRoutingBacktest.findUnique({ where: { id } });
  if (!row || row.status !== 'RUNNING' || row.lockedBy !== options.workerId) {
    return 'released';
  }
  const controller = new AbortController();
  const stopWith: { reason: BacktestStop | null } = { reason: null };
  const stop = (reason: BacktestStop): void => {
    if (stopWith.reason === null) stopWith.reason = reason;
    controller.abort();
  };
  const onOuterAbort = (): void =>
    stop(new BacktestStop('released', 'Worker shutting down'));
  options.signal.addEventListener('abort', onOuterAbort, { once: true });
  if (options.signal.aborted) onOuterAbort();

  let lastBeat = now();
  let runningMs = row.runningMs;
  const beat = async (): Promise<void> => {
    const at = now();
    runningMs += Math.max(0, at - lastBeat);
    lastBeat = at;
    const replayed = await prisma.modelRoutingBacktestTurn.count({
      where: { backtestId: id },
    });
    const updated = await prisma.modelRoutingBacktest.updateMany({
      where: { id, status: 'RUNNING', lockedBy: options.workerId },
      data: {
        lastHeartbeatAt: new Date(),
        runningMs,
        replayedTurnCount: replayed,
      },
    });
    if (updated.count === 0) {
      stop(new BacktestStop('released', 'Lease lost'));
    } else if (runningMs >= BACKTEST_MAX_RUNNING_MS) {
      stop(new BacktestStop('time_limit', 'The estimate ran out of time.'));
    }
  };
  const heartbeat = setInterval(() => {
    void beat().catch((error: unknown) =>
      logger.warn('Backtest heartbeat failed', { backtestId: id, error }),
    );
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  try {
    if (runningMs >= BACKTEST_MAX_RUNNING_MS) {
      throw new BacktestStop('time_limit', 'The estimate ran out of time.');
    }
    const requester = await prisma.user.findUnique({
      where: { id: row.requestedByUserId },
      select: { id: true },
    });
    if (!requester) throw new BacktestStop('internal', 'Requester is gone');
    if (await jevBlockedByPolicy(requester.id)) {
      throw new BacktestStop(
        'policy_blocked',
        'Your organization policy blocks the routing model.',
      );
    }
    if (row.subjectKind === 'ORGANIZATION' && row.organizationId !== null) {
      const config = await prisma.organizationConfig.findUnique({
        where: { organizationId: row.organizationId },
        select: { enforceSyncTranscripts: true },
      });
      if (config?.enforceSyncTranscripts === false) {
        throw new BacktestStop(
          'transcripts_disabled',
          'Transcript sync is off for this organization.',
        );
      }
    }
    const payer: LedgerOwner =
      row.subjectKind === 'ORGANIZATION' && row.organizationId !== null
        ? { organizationId: row.organizationId }
        : { userId: row.requestedByUserId };
    // Checked up front and every BALANCE_CHECK_EVERY_TURNS turns across all
    // lanes, so a run can overdraw by at most that many turns plus one
    // in-flight turn per lane (well under a cent at the per-turn estimate).
    // Debits stay idempotent per turn, and a run stopped here resumes free.
    const assertBalance = async (): Promise<void> => {
      const balance = await getBalance(payer);
      if (balance.balanceCredits <= 0) {
        throw new BacktestStop(
          'insufficient_credits',
          'AI Credits ran out. Buy credits to resume.',
        );
      }
    };
    await assertBalance();

    const filter = await filterForRow(row);
    const planIds = await selectPlanTurnIds(
      filter,
      row.rangeStart,
      row.rangeEnd,
      row.mode === 'FULL' ? 'full' : 'sample',
      row.externalId,
    );
    if (planIds.length === 0) {
      throw new BacktestStop(
        'no_eligible_turns',
        'There are no replayable turns in this range.',
      );
    }
    await prisma.modelRoutingBacktest.update({
      where: { id },
      data: { plannedTurnCount: planIds.length },
    });
    const planTurns = await loadPlanTurns(planIds);
    const stored = new Map<number, StoredTurn>(
      (
        await prisma.modelRoutingBacktestTurn.findMany({
          where: { backtestId: id },
          select: { transcriptTurnId: true, autoModel: true },
        })
      ).map((turn) => [turn.transcriptTurnId, turn]),
    );
    // Auto never routes to AI gateway models, so their rows are not needed.
    const catalog = await loadCloudModelCatalogForUser(requester.id, {
      workOwner: undefined,
    });
    const env = options.env ?? process.env;
    // Derived from the lane count this run will actually use, not from the
    // default: a caller raising `options.concurrency` must shrink the window,
    // or the byte budget it is derived from means nothing.
    const requestedConcurrency = clampReplayConcurrency(
      options.concurrency ?? DEFAULT_REPLAY_CONCURRENCY,
    );
    const bodyWindowSize = bodyWindowSizeFor(requestedConcurrency);
    let turnsSinceBalanceCheck = 0;

    const replayChat = async (chat: PlanTurn[]): Promise<void> => {
      let state: BacktestChatState = initialBacktestChatState();
      let conversation: AutoModelRoutingRecentMessage[] = [];
      let leading = true;
      // Replaced wholesale as the window advances, so a lane never holds more
      // than `bodyWindowSize` transcript bodies. Plan rows carry no body.
      let bodyWindow = new Map<number, string | null>();
      // This chat's archive shards. Scoped here rather than to the run: one
      // chat is one archive object, so a lane only ever needs its own.
      const shards = createChatShardCache();
      try {
        for (const [index, turn] of chat.entries()) {
          if (controller.signal.aborted) return;
          const harness = HARNESS_BY_PROVIDER[turn.provider];
          if (harness === undefined || turn.model === null) continue;
          if (!bodyWindow.has(turn.id)) {
            // Release the previous window before fetching the next so the two
            // are never live together; the budget assumes one window at a time.
            bodyWindow.clear();
            bodyWindow = await loadTurnPlaintextWindow(
              chat.slice(index, index + bodyWindowSize),
              env,
              shards,
            );
            if (controller.signal.aborted) return;
          }
          const plaintext = bodyWindow.get(turn.id) ?? null;
          const content =
            plaintext === null
              ? null
              : extractBacktestTurnContent(plaintext, harness);
          const usage = usageOf(turn);
          const startedAtMs = turn.startedAt.getTime();
          const completedAtMs = turn.completedAt?.getTime() ?? null;
          const isLeading = leading;
          leading = false;
          const already = stored.get(turn.id);
          if (already) {
            state = advanceBacktestChatState({
              autoModelId: already.autoModel,
              usage,
              turnStartedAtMs: startedAtMs,
              turnCompletedAtMs: completedAtMs,
            });
            if (content)
              conversation = appendConversation(conversation, content);
            continue;
          }

          const baselineCostUsd = backtestBaselineCostUsd(
            turn.model,
            usage,
            turn.totalCostUsd?.toNumber() ?? null,
          );
          const built = buildBacktestRoutingRequest({
            requestId: `backtest:${row.externalId}:${turn.id}`,
            harness,
            actualModelId: turn.model,
            catalog,
            content,
            conversation,
            task: turn.eventType === 'WORKTREE_PLAN_CHAT' ? 'plan' : 'execute',
            workspace: workspaceMode(turn),
          });

          let autoModelId = turn.model;
          let keptForCache = false;
          let cacheMissContextTokens = 0;
          let routingCostUsd = 0;
          let probability: number | undefined;
          let confidence: number | undefined;
          let fallbackReason: string | null = null;
          if (!built.ok) {
            fallbackReason = built.fallbackReason;
          } else {
            const { request } = built;
            if (isLeading) {
              // The fallback candidate is the turn's actual model in the id
              // form the cache check compares against.
              state = leadingBacktestChatState({
                actualModelId:
                  canonicalModelRoutingModelId(request.fallbackModelId) ===
                  canonicalModelRoutingModelId(turn.model)
                    ? request.fallbackModelId
                    : turn.model,
                usage,
                turnStartedAtMs: startedAtMs,
              });
            }
            const outcome = await evaluateWithBackoff(
              request,
              controller.signal,
              options.jev ?? {},
            );
            if (controller.signal.aborted) return;
            if (outcome.ok) {
              const decision = decideBacktestTurn({
                state,
                evaluatedModelId: outcome.result.modelId,
                candidateModelIds: request.candidates.map((c) => c.modelId),
                turnStartedAtMs: startedAtMs,
              });
              autoModelId = decision.autoModelId;
              keptForCache = decision.keptForCache;
              cacheMissContextTokens = decision.cacheMissContextTokens;
              routingCostUsd = outcome.result.costUsd ?? 0;
              probability = keptForCache
                ? undefined
                : outcome.result.selectedProbability;
              confidence = outcome.result.typesafeConfidence;
            } else {
              fallbackReason = outcome.reason;
              routingCostUsd = outcome.costUsd ?? 0;
            }
          }
          if (routingCostUsd > 0) {
            await debitModelRoutingBacktestEvaluation({
              owner: payer,
              usageRequestId: backtestUsageRequestId(row.externalId, turn.id),
              costUsd: routingCostUsd,
              metadata: {
                backtestId: row.externalId,
                transcriptTurnId: turn.externalId,
              },
            });
          }
          const autoExecutionCostUsd =
            fallbackReason === null
              ? backtestAutoExecutionCostUsd({
                  autoModelId,
                  usage,
                  cacheMissContextTokens,
                  baselineCostUsd,
                })
              : baselineCostUsd;
          await prisma.modelRoutingBacktestTurn.createMany({
            data: [
              {
                backtestId: id,
                transcriptTurnId: turn.id,
                startedAt: turn.startedAt,
                provider: turn.provider,
                actualModel: turn.model,
                autoModel: autoModelId,
                keptForCache,
                subscriptionLane:
                  turn.aiCreditsRouted !== true &&
                  turn.providerAccountKey !== null,
                baselineCostUsd: new Prisma.Decimal(baselineCostUsd),
                autoCostUsd: new Prisma.Decimal(autoExecutionCostUsd),
                routingCostUsd: new Prisma.Decimal(routingCostUsd),
                probability:
                  probability === undefined
                    ? null
                    : new Prisma.Decimal(probability),
                confidence:
                  confidence === undefined
                    ? null
                    : new Prisma.Decimal(confidence),
                fallbackReason,
              },
            ],
            skipDuplicates: true,
          });
          state = advanceBacktestChatState({
            autoModelId,
            usage,
            turnStartedAtMs: startedAtMs,
            turnCompletedAtMs: completedAtMs,
          });
          if (content) conversation = appendConversation(conversation, content);
          turnsSinceBalanceCheck += 1;
          if (turnsSinceBalanceCheck >= BALANCE_CHECK_EVERY_TURNS) {
            turnsSinceBalanceCheck = 0;
            await assertBalance();
          }
        }
      } finally {
        // Retention is the chat's lifetime: drop its shards as the lane moves
        // on, so resident archive data tracks the lanes in flight.
        shards.clear();
      }
    };

    const chats = groupBacktestChats(planTurns);
    let next = 0;
    const lanes = Array.from(
      {
        length: Math.max(1, Math.min(requestedConcurrency, chats.length)),
      },
      async (): Promise<void> => {
        while (!controller.signal.aborted) {
          const chat = chats[next];
          next += 1;
          if (chat === undefined) return;
          try {
            await replayChat(chat);
          } catch (error) {
            stop(
              error instanceof BacktestStop
                ? error
                : new BacktestStop(
                    'internal',
                    error instanceof Error ? error.message : String(error),
                    { cause: error },
                  ),
            );
          }
        }
      },
    );
    await Promise.all(lanes);
    if (stopWith.reason) throw stopWith.reason;

    await finalizeRun(row, filter, options.workerId);
    logger.info('model_routing_backtest.succeeded', {
      backtestId: row.externalId,
    });
    return 'succeeded';
  } catch (error) {
    const reason =
      error instanceof BacktestStop
        ? error
        : new BacktestStop(
            'internal',
            error instanceof Error ? error.message : String(error),
            { cause: error },
          );
    if (reason.failureCode === 'released') {
      await releaseRun(id, options.workerId);
      logger.info('model_routing_backtest.released', {
        backtestId: row.externalId,
        reason: reason.message,
      });
      return 'released';
    }
    // The failure message can embed an archive key and turn externalId (a
    // missing-shard error) and other raw detail, so only the fixed failure
    // code plus message-free error metadata reach Datadog. Prefer the wrapped
    // cause so the underlying Prisma/storage code and stack survive; it too
    // passes through safeErrorMeta, so its message never reaches the log.
    logger.warn('model_routing_backtest.failed', {
      backtestId: row.externalId,
      failureCode: reason.failureCode,
      ...safeErrorMeta(reason.cause ?? reason),
    });
    await failRun(id, options.workerId, reason.failureCode, reason.message);
    return 'failed';
  } finally {
    clearInterval(heartbeat);
    options.signal.removeEventListener('abort', onOuterAbort);
    const at = now();
    await prisma.modelRoutingBacktest
      .updateMany({
        // Never overwrite the budget of a worker that took over the lease.
        where: { id, OR: [{ lockedBy: options.workerId }, { lockedBy: null }] },
        data: { runningMs: runningMs + Math.max(0, at - lastBeat) },
      })
      .catch((error: unknown) =>
        logger.warn('Backtest running time update failed', {
          backtestId: id,
          error,
        }),
      );
  }
}

async function finalizeRun(
  row: BacktestRow,
  filter: BacktestFilter,
  workerId: string,
): Promise<void> {
  const result = await computeResult(row, filter);
  // Numbers and model ids only; the published table stays text-free.
  const resultJson: Prisma.InputJsonValue = JSON.parse(JSON.stringify(result));
  await prisma.modelRoutingBacktest.updateMany({
    where: { id: row.id, status: 'RUNNING', lockedBy: workerId },
    data: {
      status: 'SUCCEEDED',
      replayedTurnCount: result.replayedTurnCount,
      coverageTurnCount: result.coverageTurnCount,
      baselineCostUsd: new Prisma.Decimal(result.baselineCostUsd),
      autoCostUsd: new Prisma.Decimal(result.autoCostUsd),
      routingCostUsd: new Prisma.Decimal(result.routingCostUsd),
      extrapolatedSavingsUsd: new Prisma.Decimal(result.savingsUsd),
      savingsLowUsd: new Prisma.Decimal(result.savingsLowUsd),
      savingsHighUsd: new Prisma.Decimal(result.savingsHighUsd),
      result: resultJson,
      lockedBy: null,
      completedAt: new Date(),
    },
  });
}

export const ROUTING_BACKTEST_MEMORY_BUDGETS_FOR_TESTS = {
  replayBodyBudgetBytes: REPLAY_BODY_BUDGET_BYTES,
  workerMemoryLimitBytes: WORKER_MEMORY_LIMIT_BYTES,
  workerIdleBytes: WORKER_IDLE_BYTES,
  replayConcurrency: DEFAULT_REPLAY_CONCURRENCY,
  bodyWindowSize: bodyWindowSizeFor(DEFAULT_REPLAY_CONCURRENCY),
} as const;
