// ---------------------------------------------------------------------------
// Telemetry rollup builders (CAN-401).
//
// Proves the desktop Statistics panel is fully derivable from the plaintext
// tier-(c) typed columns for a whole team/org scope WITHOUT ever reading the
// encrypted body or the plaintext summary. Every query is owner-scoped and
// touches only typed/numeric/enum columns; the raw SQL deliberately never
// names `encrypted_body` or `summary`, and owner ids are bound as query
// parameters (tagged-template `$queryRaw`, matching the repo's raw-SQL style).
//
// BigInt -> safe integer conversions happen only here, at the API boundary.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { hourlyRollupsReady, hourlyRollupsServe } from './hourly-rollups';
import {
  Prisma,
  type PullRequestCheckStatus,
  type PullRequestReviewStatus,
  type PullRequestState,
  type TelemetryOwnerType,
} from '../../../generated/client';
import type {
  PrCheckStatusValue,
  PrReviewStatusValue,
  PrStateValue,
} from '@canopy/protocol/telemetry';
import {
  ADVISORY_WORKSPACE_PROJECT_IDS,
  RUN_SHARE_ID_SUFFIX,
} from '@canopy/protocol/telemetry';
import type {
  LeaderboardAgentWorkRow,
  LeaderboardCountRow,
  LeaderboardDeliveryEntryRow,
  LeaderboardPipelineStatsRow,
  LeaderboardPullRequestRow,
} from './impact-score';

const logger = loggerFor('telemetry-rollup');

export type TelemetryRollupScope =
  | {
      kind: 'owner';
      ownerType: TelemetryOwnerType;
      ownerUserId?: number | null;
      ownerOrganizationTeamId?: number | null;
      ownerOrganizationId?: number | null;
    }
  | {
      kind: 'team-members';
      ownerOrganizationId: number;
      ownerOrganizationTeamId: number;
      memberUserIds: readonly number[];
    }
  // Cross-org "everything this user authored" scope for the public profile.
  // NEVER pair this with a `TelemetryRollupFilter.attributionUserId`: both spread
  // `created_by_user_id` into the same predicate/where, so the second application
  // silently wins. The public-profile service always calls these helpers without
  // a filter.
  | {
      kind: 'user-global';
      createdByUserId: number;
      /**
       * Optional restriction on ORGANIZATION/TEAM-owned rows: only those owned
       * by one of these organizations are included. USER-owned rows are always
       * included, and an empty array therefore means "personal work only".
       *
       * Omitted (the public-profile caller) keeps the original unrestricted
       * "everything this user authored" semantics.
       *
       * This exists because authorship is not access: a user who leaves an
       * organization keeps `created_by_user_id` on every row they wrote there.
       * Any surface that keeps reporting on that work after they lose
       * membership is reporting on work they can no longer see — which matters
       * most for the Work Digest, whose narrative can be shared anonymously.
       */
      ownerOrganizationIds?: readonly number[];
      /** Team ids the user currently belongs to. Paired with the above. */
      ownerOrganizationTeamIds?: readonly number[];
    };

type OwnerScopeFilter =
  | {
      ownerType: TelemetryOwnerType;
      ownerUserId?: number | null;
      ownerOrganizationTeamId?: number | null;
      ownerOrganizationId?: number | null;
    }
  | {
      createdByUserId: { in: number[] };
      OR: [
        { ownerType: TelemetryOwnerType; ownerOrganizationId: number },
        { ownerType: TelemetryOwnerType; ownerOrganizationTeamId: number },
      ];
    }
  | {
      createdByUserId: number;
      OR: [
        { ownerType: TelemetryOwnerType },
        {
          ownerType: TelemetryOwnerType;
          ownerOrganizationId: { in: number[] };
        },
        {
          ownerType: TelemetryOwnerType;
          ownerOrganizationTeamId: { in: number[] };
        },
      ];
    }
  | { createdByUserId: number };

/**
 * Typed Prisma `where` filter for the owner scope. For single-owner scopes only
 * the one indexed owner id relevant to `ownerType` is included so rollups hit
 * the owner-prefixed composite indexes. For a `team-members` scope, the filter
 * is the union of ORGANIZATION- and TEAM-shared records authored by any team
 * member; an empty member list yields `in: []` which correctly matches zero
 * rows.
 */
export function buildOwnerScopeFilter(
  scope: TelemetryRollupScope,
): OwnerScopeFilter {
  if (scope.kind === 'user-global') {
    if (scope.ownerOrganizationIds === undefined) {
      return { createdByUserId: scope.createdByUserId };
    }
    // Scalar columns only — this filter is spread into several different
    // models' `where` clauses, so a relation traversal would have to exist on
    // every one of them.
    return {
      createdByUserId: scope.createdByUserId,
      OR: [
        { ownerType: 'USER' },
        {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: { in: [...scope.ownerOrganizationIds] },
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeamId: {
            in: [...(scope.ownerOrganizationTeamIds ?? [])],
          },
        },
      ],
    };
  }
  if (scope.kind === 'team-members') {
    return {
      createdByUserId: { in: [...scope.memberUserIds] },
      OR: [
        {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: scope.ownerOrganizationId,
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeamId: scope.ownerOrganizationTeamId,
        },
      ],
    };
  }
  switch (scope.ownerType) {
    case 'USER':
      return { ownerType: 'USER', ownerUserId: scope.ownerUserId ?? null };
    case 'TEAM':
      return {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: scope.ownerOrganizationTeamId ?? null,
      };
    case 'ORGANIZATION':
      return {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: scope.ownerOrganizationId ?? null,
      };
  }
}

/**
 * Event types that represent primary agent work (i.e. the turns that actually
 * produce repo changes). Used to filter PR provenance to the models that did
 * the work, excluding background helper turns (`WORKTREE_SUMMARY`,
 * `CHAT_SUMMARY`, `COMMIT_MESSAGE_GENERATION`, `PR_GENERATION`, `BRANCH_NAMING`,
 * …) that run after the primary work and often use a cheaper background model.
 * Advisory turns (`APP_ADVISOR` / `PIPELINE_ADVISOR`) are intentionally excluded
 * — they rarely produce repo changes.
 */
export const PRIMARY_WORK_EVENT_TYPES = [
  'WORKTREE_CHAT',
  'STANDALONE_CHAT',
  'WORKTREE_PLAN_CHAT',
  'PIPELINE_AGENT_TURN',
] as const;

export function toSafeInteger(
  value: bigint | number | string | null,
  aggregateName: string,
): number {
  if (value === null) {
    return 0;
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new RangeError(
      `Telemetry rollup aggregate ${aggregateName} exceeds Number.MAX_SAFE_INTEGER`,
    );
  }
  return numeric;
}

/**
 * Like {@link toSafeInteger} but returns `null` instead of throwing on overflow
 * or a non-finite value. Use where one out-of-range row must not abort a whole
 * best-effort aggregation (e.g. per-worktree provenance enrichment).
 */
export function toSafeIntegerOrNull(
  value: bigint | number | string | null,
): number | null {
  if (value === null) {
    return null;
  }
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

// ===========================================================================
// Token totals by provider over day buckets.
// ===========================================================================

export interface TokenProviderDayBucketRaw {
  day: Date;
  provider: string;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
  cache_read_input_tokens: bigint | number | string;
  cache_creation_input_tokens: bigint | number | string;
}

export interface TokenProviderDayBucket {
  day: Date;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

function queryTokensByProviderByDay(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
): Promise<TokenProviderDayBucketRaw[]> {
  return prisma.$queryRaw<TokenProviderDayBucketRaw[]>(Prisma.sql`
    SELECT
      date_trunc('day', started_at) AS day,
      provider,
      COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens
    FROM transcript_turns
    WHERE ${ownerPredicate(scope, '')}
      AND started_at >= ${startInclusive} AND started_at < ${endExclusive}
    GROUP BY day, provider
    ORDER BY day, provider`);
}

export async function getTokensByProviderByDay(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
): Promise<TokenProviderDayBucket[]> {
  const rows = await queryTokensByProviderByDay(
    scope,
    startInclusive,
    endExclusive,
  );
  return rows.map((row) => ({
    day: row.day,
    provider: row.provider,
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
    cacheReadInputTokens: toSafeInteger(
      row.cache_read_input_tokens,
      'cacheReadInputTokens',
    ),
    cacheCreationInputTokens: toSafeInteger(
      row.cache_creation_input_tokens,
      'cacheCreationInputTokens',
    ),
  }));
}

// ===========================================================================
// Per-category tool counts (join the child table back to transcript_turns).
// ===========================================================================

export interface ToolCategoryTotalRaw {
  tool_category: string;
  total: bigint | number | string;
}

export interface ToolCategoryTotal {
  toolCategory: string;
  total: number;
}

async function queryToolCategoryTotals(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<ToolCategoryTotalRaw[]> {
  if (await hourlyRollupsServe(startInclusive, endExclusive)) {
    return prisma.$queryRaw<ToolCategoryTotalRaw[]>(Prisma.sql`
      SELECT r.tool_category AS tool_category, COALESCE(SUM(r.tool_count), 0)::bigint AS total
      FROM telemetry_tool_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY r.tool_category
      ORDER BY r.tool_category`);
  }
  return prisma.$queryRaw<ToolCategoryTotalRaw[]>(Prisma.sql`
    SELECT tc.tool_category AS tool_category, COALESCE(SUM(tc.count), 0)::bigint AS total
    FROM transcript_turn_tool_counts tc
    JOIN transcript_turns t ON t.id = tc.transcript_turn_id
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY tc.tool_category
    ORDER BY tc.tool_category`);
}

export async function getToolCategoryTotals(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<ToolCategoryTotal[]> {
  const rows = await queryToolCategoryTotals(
    scope,
    startInclusive,
    endExclusive,
    filter,
  );
  return rows.map((row) => ({
    toolCategory: row.tool_category,
    total: toSafeInteger(row.total, `toolCategory.${row.tool_category}`),
  }));
}

// ===========================================================================
// Event/entity counts via typed Prisma groupBy/count.
// ===========================================================================

export async function getTurnEventStatusCounts(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<Array<{ eventType: string; status: string; count: number }>> {
  if (await hourlyRollupsServe(startInclusive, endExclusive)) {
    const rows = await prisma.$queryRaw<
      Array<{ event_type: string; status: string; count: bigint }>
    >(Prisma.sql`
      SELECT r.event_type::text AS event_type, r.status::text AS status,
        SUM(r.turn_count)::bigint AS count
      FROM telemetry_turn_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY r.event_type, r.status`);
    return rows.map((row) => ({
      eventType: row.event_type,
      status: row.status,
      count: toSafeInteger(row.count, 'eventTypeStatusCount'),
    }));
  }
  const groups = await prisma.transcriptTurn.groupBy({
    by: ['eventType', 'status'],
    where: {
      ...buildOwnerScopeFilter(scope),
      startedAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
    _count: { _all: true },
  });
  return groups.map((group) => ({
    eventType: group.eventType,
    status: group.status,
    count: group._count._all,
  }));
}

/**
 * Exclude advisory chat surfaces from "authored worktree" counts.
 *
 * App Advisor, plan-explore, code-review chat and the Pipeline Assistant have
 * no `workspaces/index.json` row, so their telemetry rides a synthetic cowork
 * workspace. Those rows are legitimate activity — they belong in the feed and
 * in usage/cost — but a Work Entry in an advisory surface is not a worktree
 * somebody authored, and counting one as such inflates the metric.
 *
 * The desktop sends the workspace `clientLocalId` either bare (private scope)
 * or namespaced per owner target as `<id>-<16 lowercase hex>` (see
 * `scopedClampedId`). Matching is anchored to exactly those two forms: a
 * prefix match would also swallow a legitimate workspace such as
 * `app-advisor-research` and silently erase it from every worktree count.
 */
const ADVISORY_NAMESPACE_SUFFIX = /^-[0-9a-f]{16}$/;

/** Postgres equivalent of {@link isAdvisoryWorkspaceClientId}. */
const ADVISORY_CLIENT_ID_SQL_PATTERN = `^(${ADVISORY_WORKSPACE_PROJECT_IDS.join(
  '|',
)})(-[0-9a-f]{16})?$`;

export function isAdvisoryWorkspaceClientId(clientLocalId: string): boolean {
  for (const projectId of ADVISORY_WORKSPACE_PROJECT_IDS) {
    if (clientLocalId === projectId) {
      return true;
    }
    if (clientLocalId.startsWith(projectId)) {
      const rest = clientLocalId.slice(projectId.length);
      if (ADVISORY_NAMESPACE_SUFFIX.test(rest)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Internal ids of this scope's advisory workspaces.
 *
 * The database prefilter is deliberately loose (a cheap prefix match); the
 * exact form is then enforced in JS by {@link isAdvisoryWorkspaceClientId},
 * because Prisma cannot express the anchored pattern.
 */
export async function getAdvisoryWorkspaceIds(
  scope: TelemetryRollupScope,
): Promise<number[]> {
  const candidates = await prisma.workspace.findMany({
    where: {
      ...buildOwnerScopeFilter(scope),
      OR: ADVISORY_WORKSPACE_PROJECT_IDS.flatMap((projectId) => [
        { clientLocalId: projectId },
        { clientLocalId: { startsWith: `${projectId}-` } },
      ]),
    },
    select: { id: true, clientLocalId: true },
  });
  return candidates
    .filter((row) => isAdvisoryWorkspaceClientId(row.clientLocalId))
    .map((row) => row.id);
}

/** Raw-SQL exclusion, anchored to the same two accepted id forms. */
export function advisoryWorkspaceExclusionSql(alias: string): Prisma.Sql {
  const worktreeAlias = Prisma.raw(alias);
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM workspaces ws
    WHERE ws.id = ${worktreeAlias}.workspace_id
      AND ws.client_local_id ~ ${ADVISORY_CLIENT_ID_SQL_PATTERN}
  )`;
}

export async function getWorktreeCount(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<number> {
  // Advisory chat surfaces are activity, not authored worktrees.
  const advisoryWorkspaceIds = await getAdvisoryWorkspaceIds(scope);
  return prisma.worktree.count({
    where: {
      ...buildOwnerScopeFilter(scope),
      ...(advisoryWorkspaceIds.length > 0
        ? { workspaceId: { notIn: advisoryWorkspaceIds } }
        : {}),
      // Worktrees retain the existing server-observed creation/ingest window;
      // this is an entity count, not a PR domain-event query.
      createdAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
  });
}

export async function getPlanCount(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<number> {
  return prisma.plan.count({
    where: {
      ...buildOwnerScopeFilter(scope),
      // Plans retain the existing server-observed creation/ingest window;
      // this is an entity count, not a PR domain-event query.
      createdAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
  });
}

// ===========================================================================
// Pull-request rollups ("Agent PRs" / "repos with new PRs").
// ===========================================================================

export async function getOpenedPullRequestCount(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<number> {
  return prisma.worktreePullRequest.count({
    where: {
      ...buildOwnerScopeFilter(scope),
      openedAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
  });
}

/**
 * PR counts by state, optionally scoped to a window.
 *
 * The window is optional so the existing lifetime-total callers keep their
 * semantics. Anything reporting on a *period* must pass one: an unwindowed
 * histogram inside a period report reads as "PRs this week" while actually
 * counting every PR the subject has ever opened.
 */
export async function getPullRequestCountsByState(
  scope: TelemetryRollupScope,
  window?: { startInclusive: Date; endExclusive: Date },
): Promise<Array<{ state: string; count: number }>> {
  const groups = await prisma.worktreePullRequest.groupBy({
    by: ['state'],
    where: {
      ...buildOwnerScopeFilter(scope),
      // A PR counts toward the period if it entered it or was resolved in it;
      // `openedAt` alone would drop a PR opened last week and merged this one,
      // which is exactly the PR a weekly digest most wants to report.
      //
      // Nested under `AND` rather than written as a sibling `OR` key:
      // `buildOwnerScopeFilter` itself returns an `OR` for the `team-members`
      // scope, and a sibling would silently overwrite it — dropping the
      // ownership restriction and counting members' personal PRs into an org
      // report. No caller passes that scope with a window today; this makes
      // sure the first one that does is not quietly wrong.
      ...(window
        ? {
            AND: [
              {
                OR: [
                  {
                    openedAt: {
                      gte: window.startInclusive,
                      lt: window.endExclusive,
                    },
                  },
                  {
                    mergedAt: {
                      gte: window.startInclusive,
                      lt: window.endExclusive,
                    },
                  },
                ],
              },
            ],
          }
        : {}),
    },
    _count: { _all: true },
  });
  return groups.map((group) => ({
    state: group.state,
    count: group._count._all,
  }));
}

export interface DistinctPrRepoCountRaw {
  repo_count: bigint | number | string;
}

function queryDistinctPrRepoCount(
  scope: TelemetryRollupScope,
): Promise<DistinctPrRepoCountRaw[]> {
  return prisma.$queryRaw<DistinctPrRepoCountRaw[]>(Prisma.sql`
    SELECT COALESCE(COUNT(DISTINCT repo_id), 0)::bigint AS repo_count
    FROM worktree_pull_requests
    WHERE ${ownerPredicate(scope, '')}`);
}

export async function getDistinctPrRepoCount(
  scope: TelemetryRollupScope,
): Promise<number> {
  const rows = await queryDistinctPrRepoCount(scope);
  return rows.length > 0
    ? toSafeInteger(rows[0].repo_count, 'distinctPrRepoCount')
    : 0;
}

// ===========================================================================
// Generalized usage rollups for the team Statistics dashboard (CAN-377).
//
// All of these read only typed/numeric/enum columns of `transcript_turns`
// (aliased `t`) and never name `encrypted_body` or `summary`. The owner scope
// and the optional attribution-user filter are bound as query parameters; the
// only interpolated identifiers are internal constant table prefixes, never
// user input.
// ===========================================================================

/** Time-bucket granularity accepted by the dashboard rollups. */
export type TelemetryTimeGranularity = 'hour' | 'day' | 'week';

const ALLOWED_GRANULARITIES: ReadonlySet<TelemetryTimeGranularity> = new Set([
  'hour',
  'day',
  'week',
]);

/** Optional narrowing applied on top of the owner scope. */
export interface TelemetryRollupFilter {
  /** Narrow to a single attribution actor (`created_by_user_id`). */
  attributionUserId?: number | null;
}

/**
 * Validate the granularity against the allow-list before binding it into
 * `date_trunc`. Even though it is bound as a parameter, an out-of-vocabulary
 * value would surface as a Postgres error; failing fast here is clearer.
 */
function assertGranularity(
  granularity: TelemetryTimeGranularity,
): TelemetryTimeGranularity {
  if (!ALLOWED_GRANULARITIES.has(granularity)) {
    throw new RangeError(`Unsupported telemetry granularity: ${granularity}`);
  }
  return granularity;
}

/** Owner-scope predicate over `transcript_turns`, columns prefixed by `prefix`. */
function ownerPredicate(
  scope: TelemetryRollupScope,
  prefix: string,
): Prisma.Sql {
  const p = Prisma.raw(prefix ? `${prefix}.` : '');
  if (scope.kind === 'user-global') {
    if (scope.ownerOrganizationIds === undefined) {
      return Prisma.sql`${p}created_by_user_id = ${scope.createdByUserId}`;
    }
    // Mirrors `buildOwnerScopeFilter`'s membership restriction. `IN ()` is not
    // valid SQL, so an empty list becomes a FALSE arm — which is the correct
    // reading of "belongs to no organizations": personal work only.
    const orgArm =
      scope.ownerOrganizationIds.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`${p}owner_type = 'ORGANIZATION' AND ${p}owner_organization_id IN (${Prisma.join(
            [...scope.ownerOrganizationIds],
          )})`;
    const teamIds = scope.ownerOrganizationTeamIds ?? [];
    const teamArm =
      teamIds.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`${p}owner_type = 'TEAM' AND ${p}owner_organization_team_id IN (${Prisma.join(
            [...teamIds],
          )})`;
    return Prisma.sql`${p}created_by_user_id = ${scope.createdByUserId} AND (
      ${p}owner_type = 'USER'
      OR (${orgArm})
      OR (${teamArm})
    )`;
  }
  if (scope.kind === 'team-members') {
    // Team scope = the activity of that team's members: the union of
    // ORGANIZATION- and TEAM-shared records authored by any member. An empty
    // member list must match zero rows, not all rows.
    if (scope.memberUserIds.length === 0) {
      return Prisma.sql`FALSE`;
    }
    return Prisma.sql`${p}created_by_user_id IN (${Prisma.join([
      ...scope.memberUserIds,
    ])}) AND (
      (${p}owner_type = 'ORGANIZATION' AND ${p}owner_organization_id = ${scope.ownerOrganizationId})
      OR (${p}owner_type = 'TEAM' AND ${p}owner_organization_team_id = ${scope.ownerOrganizationTeamId})
    )`;
  }
  switch (scope.ownerType) {
    case 'USER':
      return Prisma.sql`${p}owner_type = 'USER' AND ${p}owner_user_id = ${scope.ownerUserId ?? null}`;
    case 'TEAM':
      return Prisma.sql`${p}owner_type = 'TEAM' AND ${p}owner_organization_team_id = ${scope.ownerOrganizationTeamId ?? null}`;
    case 'ORGANIZATION':
      return Prisma.sql`${p}owner_type = 'ORGANIZATION' AND ${p}owner_organization_id = ${scope.ownerOrganizationId ?? null}`;
  }
}

/** Optional `AND created_by_user_id = $n` fragment, or empty. */
function attributionPredicate(
  prefix: string,
  filter?: TelemetryRollupFilter,
): Prisma.Sql {
  if (filter?.attributionUserId == null) {
    return Prisma.empty;
  }
  const p = Prisma.raw(prefix ? `${prefix}.` : '');
  return Prisma.sql`AND ${p}created_by_user_id = ${filter.attributionUserId}`;
}

/** Cost aggregates are non-integer; coerce numeric/Decimal/string to a number. */
function toCostNumber(value: Prisma.Decimal | number | string | null): number {
  if (value === null) {
    return 0;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

// ---------------------------------------------------------------------------
// Token timeseries by provider/model with configurable granularity.
// ---------------------------------------------------------------------------

interface TokenKeyBucketRaw {
  bucket: Date;
  key: string;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
  cache_read_input_tokens: bigint | number | string;
  cache_creation_input_tokens: bigint | number | string;
}

export interface TokenKeyBucket {
  bucket: Date;
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** The chart key: the turn's provider, or its model with NULL as 'unknown'. */
type BucketKey = 'provider' | 'model';

function rawBucketKey(key: BucketKey): Prisma.Sql {
  return key === 'provider'
    ? Prisma.sql`t.provider`
    : Prisma.sql`COALESCE(t.model, 'unknown')`;
}

/** The rollup stores the model key already coalesced to 'unknown'. */
function rollupBucketKey(key: BucketKey): Prisma.Sql {
  return key === 'provider' ? Prisma.sql`r.provider` : Prisma.sql`r.model_key`;
}

async function queryTokensByKeyByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  key: BucketKey,
  filter?: TelemetryRollupFilter,
): Promise<TokenKeyBucketRaw[]> {
  if (await hourlyRollupsServe(startInclusive, endExclusive)) {
    return prisma.$queryRaw<TokenKeyBucketRaw[]>(Prisma.sql`
      SELECT
        date_trunc(${assertGranularity(granularity)}, r.hour) AS bucket,
        ${rollupBucketKey(key)} AS key,
        COALESCE(SUM(r.input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(r.output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(r.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
        COALESCE(SUM(r.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens
      FROM telemetry_turn_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY bucket, key
      ORDER BY bucket, key`);
  }
  const keyExpr = rawBucketKey(key);
  return prisma.$queryRaw<TokenKeyBucketRaw[]>(Prisma.sql`
    SELECT
      date_trunc(${assertGranularity(granularity)}, t.started_at) AS bucket,
      ${keyExpr} AS key,
      COALESCE(SUM(t.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(t.output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(t.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(t.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY bucket, key
    ORDER BY bucket, key`);
}

function mapTokenBuckets(rows: TokenKeyBucketRaw[]): TokenKeyBucket[] {
  return rows.map((row) => ({
    bucket: row.bucket,
    key: row.key,
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
    cacheReadInputTokens: toSafeInteger(
      row.cache_read_input_tokens,
      'cacheReadInputTokens',
    ),
    cacheCreationInputTokens: toSafeInteger(
      row.cache_creation_input_tokens,
      'cacheCreationInputTokens',
    ),
  }));
}

export async function getTokensByProviderByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  filter?: TelemetryRollupFilter,
): Promise<TokenKeyBucket[]> {
  const rows = await queryTokensByKeyByBucket(
    scope,
    startInclusive,
    endExclusive,
    granularity,
    'provider',
    filter,
  );
  return mapTokenBuckets(rows);
}

export async function getTokensByModelByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  filter?: TelemetryRollupFilter,
): Promise<TokenKeyBucket[]> {
  const rows = await queryTokensByKeyByBucket(
    scope,
    startInclusive,
    endExclusive,
    granularity,
    'model',
    filter,
  );
  return mapTokenBuckets(rows);
}

// ---------------------------------------------------------------------------
// Cost timeseries by provider/model with configurable granularity.
// ---------------------------------------------------------------------------

interface CostKeyBucketRaw {
  bucket: Date;
  key: string;
  total_cost_usd: Prisma.Decimal | number | string | null;
}

export interface CostKeyBucket {
  bucket: Date;
  key: string;
  totalCostUsd: number;
}

async function queryCostByKeyByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  key: BucketKey,
  filter?: TelemetryRollupFilter,
): Promise<CostKeyBucketRaw[]> {
  if (await hourlyRollupsServe(startInclusive, endExclusive)) {
    return prisma.$queryRaw<CostKeyBucketRaw[]>(Prisma.sql`
      SELECT
        date_trunc(${assertGranularity(granularity)}, r.hour) AS bucket,
        ${rollupBucketKey(key)} AS key,
        COALESCE(SUM(r.total_cost_usd), 0)::numeric AS total_cost_usd
      FROM telemetry_turn_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY bucket, key
      ORDER BY bucket, key`);
  }
  const keyExpr = rawBucketKey(key);
  return prisma.$queryRaw<CostKeyBucketRaw[]>(Prisma.sql`
    SELECT
      date_trunc(${assertGranularity(granularity)}, t.started_at) AS bucket,
      ${keyExpr} AS key,
      COALESCE(SUM(t.total_cost_usd), 0)::numeric AS total_cost_usd
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY bucket, key
    ORDER BY bucket, key`);
}

function mapCostBuckets(rows: CostKeyBucketRaw[]): CostKeyBucket[] {
  return rows.map((row) => ({
    bucket: row.bucket,
    key: row.key,
    totalCostUsd: toCostNumber(row.total_cost_usd),
  }));
}

export async function getCostByProviderByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  filter?: TelemetryRollupFilter,
): Promise<CostKeyBucket[]> {
  const rows = await queryCostByKeyByBucket(
    scope,
    startInclusive,
    endExclusive,
    granularity,
    'provider',
    filter,
  );
  return mapCostBuckets(rows);
}

export async function getCostByModelByBucket(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  granularity: TelemetryTimeGranularity,
  filter?: TelemetryRollupFilter,
): Promise<CostKeyBucket[]> {
  const rows = await queryCostByKeyByBucket(
    scope,
    startInclusive,
    endExclusive,
    granularity,
    'model',
    filter,
  );
  return mapCostBuckets(rows);
}

// ---------------------------------------------------------------------------
// Active subscription-account months (billed-cost rollup input).
// ---------------------------------------------------------------------------

interface SubscriptionAccountMonthRaw {
  month: Date;
  account_key: string;
  provider: string;
  plan_type: string | null;
}

export interface SubscriptionAccountMonth {
  /** First instant of the calendar month (DB `date_trunc('month', ...)`). */
  month: Date;
  /** Stable `${provider}:${email}` attribution key. */
  accountKey: string;
  /** Lowercase provider string (`claude` / `codex`). */
  provider: string;
  /** Latest raw plan-type string observed for the account that month. */
  planType: string | null;
}

/**
 * Group attributed (non-AI-Credits-routed) turns into distinct
 * (calendar-month, subscription account) pairs, with the latest plan-type
 * observed per pair.
 *
 * The query is widened to the WHOLE calendar months overlapping
 * `[startInclusive, endExclusive)` so "active in this month" and the daily
 * amortization in `billed-cost.ts` are stable regardless of the selected
 * sub-range — an account active anywhere in a boundary month still counts for
 * that month, and its month price is later amortized only over the days that
 * intersect the range.
 */
export async function getActiveSubscriptionAccountMonths(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<SubscriptionAccountMonth[]> {
  // The window is widened to whole months, which are whole hours.
  const rows = (await hourlyRollupsReady())
    ? await prisma.$queryRaw<SubscriptionAccountMonthRaw[]>(Prisma.sql`
    WITH bounds AS (
      SELECT
        date_trunc('month', ${startInclusive}::timestamp) AS start_month,
        date_trunc('month', ${endExclusive}::timestamp - interval '1 microsecond')
          + interval '1 month' AS end_exclusive
    )
    SELECT
      date_trunc('month', r.hour) AS month,
      r.provider_account_key AS account_key,
      r.provider::text AS provider,
      -- Each row's latest turn start picks the latest plan type, as the raw
      -- query's ORDER BY started_at DESC does.
      (array_agg(r.provider_plan_type ORDER BY r.account_last_started_at DESC NULLS LAST)
        FILTER (WHERE r.has_provider_plan_type))[1] AS plan_type
    FROM telemetry_turn_hourly_rollups r, bounds
    WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      AND r.has_provider_account_key
      AND NOT r.ai_credits_routed
      AND r.hour >= bounds.start_month
      AND r.hour < bounds.end_exclusive
    GROUP BY month, account_key, provider
    ORDER BY month, account_key`)
    : await prisma.$queryRaw<SubscriptionAccountMonthRaw[]>(Prisma.sql`
    WITH bounds AS (
      SELECT
        date_trunc('month', ${startInclusive}::timestamp) AS start_month,
        date_trunc('month', ${endExclusive}::timestamp - interval '1 microsecond')
          + interval '1 month' AS end_exclusive
    )
    SELECT
      date_trunc('month', t.started_at) AS month,
      t.provider_account_key AS account_key,
      t.provider::text AS provider,
      (array_agg(t.provider_plan_type ORDER BY t.started_at DESC)
        FILTER (WHERE t.provider_plan_type IS NOT NULL))[1] AS plan_type
    FROM transcript_turns t, bounds
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.provider_account_key IS NOT NULL
      AND t.ai_credits_routed IS NOT TRUE
      AND t.started_at >= bounds.start_month
      AND t.started_at < bounds.end_exclusive
    GROUP BY month, account_key, provider
    ORDER BY month, account_key`);
  return rows.map((row) => ({
    month: row.month,
    accountKey: row.account_key,
    provider: row.provider.toLowerCase(),
    planType: row.plan_type,
  }));
}

// ---------------------------------------------------------------------------
// Windowed turn totals (headline cards + period-over-period deltas).
// ---------------------------------------------------------------------------

interface TurnTotalsRaw {
  total_cost_usd: Prisma.Decimal | number | string | null;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
  cache_read_input_tokens: bigint | number | string;
  cache_creation_input_tokens: bigint | number | string;
  turn_count: bigint | number | string;
}

export interface TurnTotals {
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  turnCount: number;
}

export async function getTurnTotals(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<TurnTotals> {
  const rows = (await hourlyRollupsServe(startInclusive, endExclusive))
    ? await prisma.$queryRaw<TurnTotalsRaw[]>(Prisma.sql`
    SELECT
      COALESCE(SUM(r.total_cost_usd), 0)::numeric AS total_cost_usd,
      COALESCE(SUM(r.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(r.output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(r.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(r.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
      COALESCE(SUM(r.turn_count), 0)::bigint AS turn_count
    FROM telemetry_turn_hourly_rollups r
    WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}`)
    : await prisma.$queryRaw<TurnTotalsRaw[]>(Prisma.sql`
    SELECT
      COALESCE(SUM(t.total_cost_usd), 0)::numeric AS total_cost_usd,
      COALESCE(SUM(t.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(t.output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(t.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(t.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
      COUNT(*)::bigint AS turn_count
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}`);
  const row = rows[0];
  if (!row) {
    return {
      totalCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      turnCount: 0,
    };
  }
  return {
    totalCostUsd: toCostNumber(row.total_cost_usd),
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
    cacheReadInputTokens: toSafeInteger(
      row.cache_read_input_tokens,
      'cacheReadInputTokens',
    ),
    cacheCreationInputTokens: toSafeInteger(
      row.cache_creation_input_tokens,
      'cacheCreationInputTokens',
    ),
    turnCount: toSafeInteger(row.turn_count, 'turnCount'),
  };
}

interface AutoRoutingSavingsRaw {
  auto_turn_count: bigint | number | string;
  comparable_turn_count: bigint | number | string;
  benchmark_estimated_execution_cost_usd:
    | Prisma.Decimal
    | number
    | string
    | null;
  selected_execution_cost_usd: Prisma.Decimal | number | string | null;
  routing_cost_usd: Prisma.Decimal | number | string | null;
  actual_with_auto_cost_usd: Prisma.Decimal | number | string | null;
  net_estimated_savings_usd: Prisma.Decimal | number | string | null;
}

export interface AutoRoutingSavingsRollup {
  autoTurnCount: number;
  comparableTurnCount: number;
  benchmarkEstimatedExecutionCostUsd: number | null;
  selectedExecutionCostUsd: number | null;
  routingCostUsd: number | null;
  actualWithAutoCostUsd: number | null;
  netEstimatedSavingsUsd: number | null;
}

/** Sum only precomputed, comparable Auto turns; no repricing occurs here. */
export async function getAutoRoutingSavings(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<AutoRoutingSavingsRollup> {
  const rows = (await hourlyRollupsServe(startInclusive, endExclusive))
    ? await prisma.$queryRaw<AutoRoutingSavingsRaw[]>(Prisma.sql`
    SELECT
      COALESCE(SUM(r.auto_turn_count), 0)::bigint AS auto_turn_count,
      COALESCE(SUM(r.comparable_turn_count), 0)::bigint AS comparable_turn_count,
      -- NULL, like the raw SUM, when no comparable turn had the field.
      CASE WHEN SUM(r.benchmark_cost_count) > 0 THEN SUM(r.benchmark_cost_usd) END
        AS benchmark_estimated_execution_cost_usd,
      CASE WHEN SUM(r.selected_cost_count) > 0 THEN SUM(r.selected_cost_usd) END
        AS selected_execution_cost_usd,
      CASE WHEN SUM(r.routing_cost_count) > 0 THEN SUM(r.routing_cost_usd) END
        AS routing_cost_usd,
      CASE WHEN SUM(r.actual_with_auto_cost_count) > 0 THEN SUM(r.actual_with_auto_cost_usd) END
        AS actual_with_auto_cost_usd,
      CASE WHEN SUM(r.net_savings_count) > 0 THEN SUM(r.net_savings_usd) END
        AS net_estimated_savings_usd
    FROM telemetry_turn_hourly_rollups r
    WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}`)
    : await prisma.$queryRaw<AutoRoutingSavingsRaw[]>(Prisma.sql`
    SELECT
      COUNT(*) FILTER (
        WHERE t.model_routing_json->>'selectionMode' = 'auto'
      )::bigint AS auto_turn_count,
      COUNT(*) FILTER (
        WHERE t.model_routing_json#>>'{savings,status}' = 'computed'
      )::bigint AS comparable_turn_count,
      SUM((t.model_routing_json#>>'{savings,benchmarkEstimatedExecutionCostUsd}')::numeric)
        FILTER (WHERE t.model_routing_json#>>'{savings,status}' = 'computed')
        AS benchmark_estimated_execution_cost_usd,
      SUM((t.model_routing_json#>>'{savings,selectedExecutionCostUsd}')::numeric)
        FILTER (WHERE t.model_routing_json#>>'{savings,status}' = 'computed')
        AS selected_execution_cost_usd,
      SUM((t.model_routing_json->>'routingCostUsd')::numeric)
        FILTER (WHERE t.model_routing_json#>>'{savings,status}' = 'computed')
        AS routing_cost_usd,
      SUM((t.model_routing_json#>>'{savings,actualWithAutoCostUsd}')::numeric)
        FILTER (WHERE t.model_routing_json#>>'{savings,status}' = 'computed')
        AS actual_with_auto_cost_usd,
      SUM((t.model_routing_json#>>'{savings,netEstimatedSavingsUsd}')::numeric)
        FILTER (WHERE t.model_routing_json#>>'{savings,status}' = 'computed')
        AS net_estimated_savings_usd
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}`);
  const row = rows[0];
  const autoTurnCount = row
    ? toSafeInteger(row.auto_turn_count, 'autoTurnCount')
    : 0;
  const comparableTurnCount = row
    ? toSafeInteger(row.comparable_turn_count, 'comparableTurnCount')
    : 0;
  const money = (
    value: Prisma.Decimal | number | string | null | undefined,
  ): number | null =>
    comparableTurnCount === 0 || value == null ? null : toCostNumber(value);
  return {
    autoTurnCount,
    comparableTurnCount,
    benchmarkEstimatedExecutionCostUsd: money(
      row?.benchmark_estimated_execution_cost_usd,
    ),
    selectedExecutionCostUsd: money(row?.selected_execution_cost_usd),
    routingCostUsd: money(row?.routing_cost_usd),
    actualWithAutoCostUsd: money(row?.actual_with_auto_cost_usd),
    netEstimatedSavingsUsd: money(row?.net_estimated_savings_usd),
  };
}

// ---------------------------------------------------------------------------
// Per-UTC-day turn counts (public-profile contribution heatmap).
// ---------------------------------------------------------------------------

interface TurnDayCountRaw {
  day: Date;
  turn_count: bigint | number | string;
}

export interface TurnDayCountBucket {
  /** UTC start-of-day (`date_trunc('day', started_at)`). */
  day: Date;
  count: number;
}

/**
 * Count agent turns per UTC calendar day in `[startInclusive, endExclusive)`.
 * Buckets are `date_trunc('day', started_at)` in server/Postgres UTC, so the
 * result is viewer-independent and cacheable. Days with zero turns are absent
 * from the result (the caller fills gaps).
 */
export async function getTurnCountsByDay(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
): Promise<TurnDayCountBucket[]> {
  const rows = await prisma.$queryRaw<TurnDayCountRaw[]>(Prisma.sql`
    SELECT
      date_trunc('day', t.started_at) AS day,
      COUNT(*)::bigint AS turn_count
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY day
    ORDER BY day`);
  return rows.map((row) => ({
    day: row.day,
    count: toSafeInteger(row.turn_count, 'turnDayCount'),
  }));
}

// ---------------------------------------------------------------------------
// Per-person (attribution actor) rollup.
// ---------------------------------------------------------------------------

interface UserUsageRaw {
  user_external_id: string | null;
  user_name: string | null;
  total_cost_usd: Prisma.Decimal | number | string | null;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
  cache_read_input_tokens: bigint | number | string;
  cache_creation_input_tokens: bigint | number | string;
  turn_count: bigint | number | string;
  tool_use_count: bigint | number | string;
}

export interface UserUsage {
  userExternalId: string | null;
  userName: string | null;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  turnCount: number;
  toolUseCount: number;
}

export async function getUsageByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<UserUsage[]> {
  const rows = (await hourlyRollupsServe(startInclusive, endExclusive))
    ? await prisma.$queryRaw<UserUsageRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COALESCE(SUM(r.total_cost_usd), 0)::numeric AS total_cost_usd,
      COALESCE(SUM(r.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(r.output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(r.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(r.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
      COALESCE(SUM(r.turn_count), 0)::bigint AS turn_count,
      COALESCE(SUM(r.tool_use_count), 0)::bigint AS tool_use_count
    FROM telemetry_turn_hourly_rollups r
    JOIN users u ON u.id = r.created_by_user_id
    WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
    GROUP BY u.external_id, u.name
    ORDER BY total_cost_usd DESC`)
    : await prisma.$queryRaw<UserUsageRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COALESCE(SUM(t.total_cost_usd), 0)::numeric AS total_cost_usd,
      COALESCE(SUM(t.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(t.output_tokens), 0)::bigint AS output_tokens,
      COALESCE(SUM(t.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens,
      COALESCE(SUM(t.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
      COUNT(*)::bigint AS turn_count,
      COALESCE(SUM(t.tool_use_count), 0)::bigint AS tool_use_count
    FROM transcript_turns t
    JOIN users u ON u.id = t.created_by_user_id
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY u.external_id, u.name
    ORDER BY total_cost_usd DESC`);
  return rows.map((row) => ({
    userExternalId: row.user_external_id,
    userName: row.user_name,
    totalCostUsd: toCostNumber(row.total_cost_usd),
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
    cacheReadInputTokens: toSafeInteger(
      row.cache_read_input_tokens,
      'cacheReadInputTokens',
    ),
    cacheCreationInputTokens: toSafeInteger(
      row.cache_creation_input_tokens,
      'cacheCreationInputTokens',
    ),
    turnCount: toSafeInteger(row.turn_count, 'turnCount'),
    toolUseCount: toSafeInteger(row.tool_use_count, 'toolUseCount'),
  }));
}

// ---------------------------------------------------------------------------
// Per-PR rows for the People leaderboard.
//
// One bounded `findMany` selecting only plaintext PR columns + the joined
// author. Feeds BOTH per-PR Impact scoring and every PR-derived aggregate
// column; all aggregation happens in the JS reducer (`impact-score.ts`), so no
// parallel FILTER-aggregate SQL is needed. Never selects encrypted bodies.
// ---------------------------------------------------------------------------

function toPrState(state: PullRequestState): PrStateValue {
  switch (state) {
    case 'OPEN':
      return 'open';
    case 'MERGED':
      return 'merged';
    case 'CLOSED':
      return 'closed';
    case 'DRAFT':
      return 'draft';
  }
}

function toPrCheckStatus(status: PullRequestCheckStatus): PrCheckStatusValue {
  switch (status) {
    case 'PASSING':
      return 'passing';
    case 'FAILING':
      return 'failing';
    case 'PENDING':
      return 'pending';
    case 'NEUTRAL':
      return 'neutral';
    case 'NONE':
      return 'none';
  }
}

function toPrReviewStatus(
  status: PullRequestReviewStatus,
): PrReviewStatusValue {
  switch (status) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'PENDING':
      return 'pending';
    case 'NONE':
      return 'none';
  }
}

/**
 * Upper bound on PR rows pulled into memory for the JS-side leaderboard reduce.
 * Guards request memory/latency for high-PR-volume orgs over wide (up to
 * 90-day) ranges; a truncation warning is logged when the cap is reached.
 */
const MAX_LEADERBOARD_PR_ROWS = 10_000;

function dedupeLeaderboardPullRequestRows<
  T extends {
    prUrl: string | null;
    repoId: string | null;
    prNumber: number | null;
    updatedAt?: Date | null;
    createdByUser: { externalId: string };
  },
>(rows: T[]): T[] {
  const dedupedRows: T[] = [];
  const rowIndexByIdentity = new Map<string, number>();

  for (const row of rows) {
    const prIdentity =
      row.prUrl ??
      (row.repoId != null && row.prNumber != null
        ? `${row.repoId}#${row.prNumber}`
        : null);
    if (prIdentity == null) {
      dedupedRows.push(row);
      continue;
    }

    const identity = `${row.createdByUser.externalId}|${prIdentity}`;
    const existingIndex = rowIndexByIdentity.get(identity);
    if (existingIndex == null) {
      rowIndexByIdentity.set(identity, dedupedRows.length);
      dedupedRows.push(row);
      continue;
    }

    const existing = dedupedRows[existingIndex];
    if (
      (row.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY) >
      (existing.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY)
    ) {
      dedupedRows[existingIndex] = row;
    }
  }

  return dedupedRows;
}

export async function getOpenedPullRequestRowsForLeaderboard(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardPullRequestRow[]> {
  const rows = await prisma.worktreePullRequest.findMany({
    where: {
      ...buildOwnerScopeFilter(scope),
      openedAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
    select: {
      title: true,
      state: true,
      checkStatus: true,
      reviewStatus: true,
      hasConflicts: true,
      additions: true,
      deletions: true,
      changedFiles: true,
      openedAt: true,
      mergedAt: true,
      repoId: true,
      prNumber: true,
      prUrl: true,
      updatedAt: true,
      createdByUser: { select: { externalId: true, name: true } },
    },
    // The leaderboard reduces these rows in JS, so cap the result to keep
    // request memory/latency bounded for high-PR-volume orgs over wide ranges.
    // Newest-first so a truncated window keeps the most recent activity. Fetch
    // one extra row so a full result set can be distinguished from genuine
    // truncation (exactly MAX legitimate rows must not trip the warning).
    orderBy: { openedAt: 'desc' },
    take: MAX_LEADERBOARD_PR_ROWS + 1,
  });
  const truncated = rows.length > MAX_LEADERBOARD_PR_ROWS;
  if (truncated) {
    logger.warn('Opened PR leaderboard row cap hit', {
      limit: MAX_LEADERBOARD_PR_ROWS,
    });
  }
  const cappedRows = dedupeLeaderboardPullRequestRows(rows).slice(
    0,
    MAX_LEADERBOARD_PR_ROWS,
  );
  return cappedRows.map((row) => ({
    userExternalId: row.createdByUser.externalId,
    userName: row.createdByUser.name,
    title: row.title,
    state: toPrState(row.state),
    checkStatus: toPrCheckStatus(row.checkStatus),
    reviewStatus: toPrReviewStatus(row.reviewStatus),
    hasConflicts: row.hasConflicts,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changedFiles,
    openedAt: row.openedAt,
    mergedAt: row.mergedAt,
    repoId: row.repoId,
  }));
}

/**
 * Shared merged-PR cohort for leaderboard merged counts and PR-derived Impact
 * scoring, as well as the "Team impact over time" chart. Filtering on
 * `state = MERGED` plus `mergedAt` (not the record's `createdAt` sync
 * timestamp) keeps every merged metric on the same domain-event window. The
 * supporting `wt_pr_owner_*_merged_idx` indexes cover this filter. Newest
 * merges come first so a truncated window keeps the most recent activity.
 */
export async function getMergedPullRequestRowsForImpact(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardPullRequestRow[]> {
  const rows = await prisma.worktreePullRequest.findMany({
    where: {
      ...buildOwnerScopeFilter(scope),
      state: 'MERGED',
      mergedAt: { gte: startInclusive, lt: endExclusive },
      ...(filter?.attributionUserId != null
        ? { createdByUserId: filter.attributionUserId }
        : {}),
    },
    select: {
      title: true,
      repoName: true,
      prNumber: true,
      prUrl: true,
      state: true,
      checkStatus: true,
      reviewStatus: true,
      hasConflicts: true,
      additions: true,
      deletions: true,
      changedFiles: true,
      openedAt: true,
      mergedAt: true,
      repoId: true,
      updatedAt: true,
      createdByUser: { select: { externalId: true, name: true } },
    },
    orderBy: { mergedAt: 'desc' },
    take: MAX_LEADERBOARD_PR_ROWS + 1,
  });
  const truncated = rows.length > MAX_LEADERBOARD_PR_ROWS;
  if (truncated) {
    logger.warn('Merged PR impact row cap hit', {
      limit: MAX_LEADERBOARD_PR_ROWS,
    });
  }
  const cappedRows = dedupeLeaderboardPullRequestRows(rows).slice(
    0,
    MAX_LEADERBOARD_PR_ROWS,
  );
  return cappedRows.map((row) => ({
    userExternalId: row.createdByUser.externalId,
    userName: row.createdByUser.name,
    title: row.title,
    repoName: row.repoName,
    prNumber: row.prNumber,
    prUrl: row.prUrl,
    state: toPrState(row.state),
    checkStatus: toPrCheckStatus(row.checkStatus),
    reviewStatus: toPrReviewStatus(row.reviewStatus),
    hasConflicts: row.hasConflicts,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changedFiles,
    openedAt: row.openedAt,
    mergedAt: row.mergedAt,
    repoId: row.repoId,
  }));
}

// ---------------------------------------------------------------------------
// Per-user worktree / plan / implemented-plan counts for the leaderboard.
//
// Raw SQL grouped by author and joined to `users` so every per-user source
// shares the same string key (`user_external_id`). Owner scope + range +
// optional attribution are bound as parameters; never selects bodies/summaries.
// ---------------------------------------------------------------------------

interface UserCountRaw {
  user_external_id: string | null;
  user_name: string | null;
  count: bigint | number | string;
}

function mapUserCounts(rows: UserCountRaw[]): LeaderboardCountRow[] {
  return rows.map((row) => ({
    userExternalId: row.user_external_id,
    userName: row.user_name,
    count: toSafeInteger(row.count, 'userCount'),
  }));
}

export async function getWorktreeCountByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardCountRow[]> {
  const rows = await prisma.$queryRaw<UserCountRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COUNT(*)::bigint AS count
    FROM worktrees w
    JOIN users u ON u.id = w.created_by_user_id
    WHERE ${ownerPredicate(scope, 'w')} ${attributionPredicate('w', filter)}
      AND ${advisoryWorkspaceExclusionSql('w')}
      AND w.created_at >= ${startInclusive} AND w.created_at < ${endExclusive}
    GROUP BY u.external_id, u.name`);
  return mapUserCounts(rows);
}

export async function getPlanCountByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardCountRow[]> {
  const rows = await prisma.$queryRaw<UserCountRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COUNT(*)::bigint AS count
    FROM plans p
    JOIN users u ON u.id = p.created_by_user_id
    WHERE ${ownerPredicate(scope, 'p')} ${attributionPredicate('p', filter)}
      AND p.created_at >= ${startInclusive} AND p.created_at < ${endExclusive}
    GROUP BY u.external_id, u.name`);
  return mapUserCounts(rows);
}

/**
 * Per-user count of implemented plans (approved via any implement path, i.e.
 * `implementation_started_at IS NOT NULL`) whose implementation started in
 * range. Windowing on `implementation_started_at` (not `created_at`) aligns the
 * leaderboard with the member-profile feed and with "plans I implemented this
 * period"; drives the execution bonus.
 */
export async function getImplementedPlanCountByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardCountRow[]> {
  const rows = await prisma.$queryRaw<UserCountRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COUNT(*)::bigint AS count
    FROM plans p
    JOIN users u ON u.id = p.created_by_user_id
    WHERE ${ownerPredicate(scope, 'p')} ${attributionPredicate('p', filter)}
      AND p.implementation_started_at IS NOT NULL
      AND p.implementation_started_at >= ${startInclusive}
      AND p.implementation_started_at < ${endExclusive}
    GROUP BY u.external_id, u.name`);
  return mapUserCounts(rows);
}

// ---------------------------------------------------------------------------
// Non-code delivery track: Cowork Work Entries + Cowork shared runs.
//
// Both queries scope on `transcript_turns` / `shared_runs` — NEVER on
// `worktrees` or `workspaces`. Those containers carry their own owner columns,
// but owner scope is frozen at first write: a workspace first synced before its
// author joined an org stays USER-owned while its later turns are
// ORGANIZATION-owned, so scoping on the container would silently drop that
// org's activity. `getMostExpensiveRuns` already sets this precedent. The
// `worktrees` -> `workspaces` join exists purely to read `workspace_type`.
// ---------------------------------------------------------------------------

/**
 * Upper bound on Cowork delivery entry rows pulled into memory for the JS-side
 * reduce, mirroring {@link MAX_LEADERBOARD_PR_ROWS}.
 */
const MAX_LEADERBOARD_DELIVERY_ROWS = 10_000;

/** Artifact-producing tool categories; `FILE_DELETE` is deliberately excluded. */
const DELIVERY_ARTIFACT_TOOL_CATEGORIES = Prisma.sql`('WRITE_EDIT', 'FILE_ADD', 'FILE_EDIT')`;

// Agent-work scoring buckets account for all current ToolCategory values.
// THINKING, PLAN, ASK_USER, CLAUDE, and OTHER are intentionally unweighted;
// newly added categories remain weight 0 until explicitly reviewed here.
const AGENT_WORK_MUTATING_TOOL_CATEGORIES = Prisma.sql`('BASH', 'WRITE_EDIT', 'FILE_EDIT', 'FILE_ADD', 'FILE_DELETE', 'PIPELINE_EDITOR', 'MCP')`;
const AGENT_WORK_ORCHESTRATION_TOOL_CATEGORIES = Prisma.sql`('AGENT', 'WORKFLOW', 'TASKS', 'TASK_STOP', 'SKILLS', 'SCHEDULE_WAKEUP')`;
const AGENT_WORK_READ_TOOL_CATEGORIES = Prisma.sql`('READ', 'READ_LINES', 'SEARCH', 'GREP', 'WEB', 'MONITOR', 'SCRIPT_OUTPUT', 'WATCHER', 'CANOPY', 'GRAPH', 'APP_ADVISOR')`;

interface DeliveryEntryRaw {
  user_external_id: string | null;
  user_name: string | null;
  entry_external_id: string;
  entry_client_local_id: string;
  entry_label: string;
  entry_status: string | null;
  success_turns: bigint | number | string;
  last_success_at: Date;
  artifact_actions: bigint | number | string | null;
  external_actions: bigint | number | string | null;
}

/**
 * Trailing `-<16 hex>` namespace suffix appended by the desktop's
 * `scopedClampedId` (one per owner target) and by `runShareClientLocalId`.
 */
const CLIENT_ID_NAMESPACE_SUFFIX = /-[0-9a-f]{16}$/;

/**
 * One row per Cowork Work Entry with in-range activity, for the Impact delivery
 * track. Never names `encrypted_body` or `summary`.
 *
 * The `NOT LIKE '%-<RUN_SHARE_ID_SUFFIX>'` filter drops the share-namespace
 * duplicate worktrees the explicit "Share run" ingest writes (CAN-395). Those
 * rows are USER-owned copies of the ambient ones: under team/org scope the
 * owner predicate already excludes them, but a `user-global` scope keeps them —
 * the public-profile variant because it has no owner filter at all, and the
 * membership-restricted digest variant because its `owner_type = 'USER'` arm
 * admits exactly these. So without this exclusion a shared Cowork entry would
 * be counted twice — on exactly the entries the shared-run bonus rewards.
 *
 * That filter alone is NOT sufficient for every scope, because ambient sync ALSO
 * namespaces per owner target (`scopedClampedId` appends
 * `sha256(scopeTargetKey).slice(0, 16)`) and `resolveShareTargets` fans out to
 * every associated org/team. A user in two orgs — or one who switched private ->
 * organization mid-entry — therefore has several `worktrees` rows for the same
 * local Work Entry, and the entry would score once per row (double base, double
 * linkage, double done, and an inflated `scoringEntryCount` that raises the
 * shared-run bonus cap). {@link dedupeDeliveryEntriesByLocalEntry} collapses
 * them back to one row per local entry for exactly the scopes whose owner
 * predicate spans more than one namespace — see
 * {@link scopeSpansMultipleOwnerNamespaces}. `kind: 'owner'` queries pin a
 * single owner and are deliberately left alone.
 *
 * Known gap: an id longer than `MAX_TELEMETRY_CLIENT_ID_LENGTH` is rewritten by
 * `clampId` as `${head}~${fnv1aHex(whole)}`, which neither ends in `-<suffix>`
 * (so it escapes the `NOT LIKE`) nor shares a base id with its siblings (the
 * hash covers the suffix too, so the JS dedup cannot collapse it either). This
 * is unreachable today — Work Entry ids are 36-char `randomUUID()` values, ~53
 * chars once namespaced, well under the 128-char bound — but do not assume
 * either layer covers it.
 */
export async function getCoworkDeliveryEntriesByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardDeliveryEntryRow[]> {
  const rows = await prisma.$queryRaw<DeliveryEntryRaw[]>(Prisma.sql`
    WITH scoped_turns AS (
      SELECT
        t.id AS turn_id,
        t.worktree_id AS worktree_id,
        t.created_by_user_id AS created_by_user_id,
        t.status AS status,
        t.started_at AS started_at
      FROM transcript_turns t
      JOIN worktrees w ON w.id = t.worktree_id
      JOIN workspaces ws ON ws.id = w.workspace_id
      WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
        AND ws.workspace_type = 'COWORK'
        AND t.event_type = 'STANDALONE_CHAT'
        AND w.client_local_id NOT LIKE ${`%-${RUN_SHARE_ID_SUFFIX}`}
        AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    ),
    entry_turns AS (
      SELECT
        s.worktree_id AS worktree_id,
        s.created_by_user_id AS created_by_user_id,
        COUNT(*) FILTER (WHERE s.status = 'SUCCESS')::bigint AS success_turns,
        MAX(s.started_at) FILTER (WHERE s.status = 'SUCCESS') AS last_success_at
      FROM scoped_turns s
      GROUP BY s.worktree_id, s.created_by_user_id
    ),
    entry_tools AS (
      -- Only SUCCESS turns contribute substance, matching \`success_turns\` in
      -- \`entry_turns\`. Without the status filter an entry whose only file edits
      -- happened inside FAILED/CANCELLED turns would be promoted from below-floor
      -- to \`substantive\` off work that never completed.
      SELECT
        s.worktree_id AS worktree_id,
        s.created_by_user_id AS created_by_user_id,
        COALESCE(SUM(tc.count) FILTER (
          WHERE tc.tool_category IN ${DELIVERY_ARTIFACT_TOOL_CATEGORIES}
        ), 0)::bigint AS artifact_actions,
        COALESCE(SUM(tc.count) FILTER (WHERE tc.tool_category = 'MCP'), 0)::bigint AS external_actions
      FROM scoped_turns s
      JOIN transcript_turn_tool_counts tc ON tc.transcript_turn_id = s.turn_id
      WHERE s.status = 'SUCCESS'
      GROUP BY s.worktree_id, s.created_by_user_id
    )
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      w.external_id AS entry_external_id,
      w.client_local_id AS entry_client_local_id,
      w.branch_name AS entry_label,
      w.status::text AS entry_status,
      et.success_turns AS success_turns,
      et.last_success_at AS last_success_at,
      COALESCE(tl.artifact_actions, 0)::bigint AS artifact_actions,
      COALESCE(tl.external_actions, 0)::bigint AS external_actions
    FROM entry_turns et
    JOIN worktrees w ON w.id = et.worktree_id
    JOIN users u ON u.id = et.created_by_user_id
    LEFT JOIN entry_tools tl
      ON tl.worktree_id = et.worktree_id
      AND tl.created_by_user_id = et.created_by_user_id
    WHERE et.success_turns > 0
    ORDER BY et.last_success_at DESC
    LIMIT ${MAX_LEADERBOARD_DELIVERY_ROWS + 1}`);

  const truncated = rows.length > MAX_LEADERBOARD_DELIVERY_ROWS;
  if (truncated) {
    logger.warn('Cowork delivery entry row cap hit', {
      limit: MAX_LEADERBOARD_DELIVERY_ROWS,
    });
  }
  const cappedRows = truncated
    ? rows.slice(0, MAX_LEADERBOARD_DELIVERY_ROWS)
    : rows;
  const deduped = scopeSpansMultipleOwnerNamespaces(scope)
    ? dedupeDeliveryEntriesByLocalEntry(cappedRows)
    : cappedRows;
  return deduped.map((row) => ({
    userExternalId: row.user_external_id,
    userName: row.user_name,
    entryExternalId: row.entry_external_id,
    entryLabel: row.entry_label,
    entryStatus: row.entry_status,
    successTurns: toSafeInteger(row.success_turns, 'deliverySuccessTurns'),
    lastSuccessAt: row.last_success_at,
    artifactActions: toSafeInteger(
      row.artifact_actions,
      'deliveryArtifactActions',
    ),
    externalActions: toSafeInteger(
      row.external_actions,
      'deliveryExternalActions',
    ),
  }));
}

/**
 * Whether a scope's owner predicate can match MORE THAN ONE owner namespace for
 * the same local Work Entry, and therefore needs JS-side dedup.
 *
 * - `user-global` matches every namespaced copy ambient sync fanned out. The
 *   unrestricted variant (public profile) has no owner predicate at all; the
 *   membership-restricted variant (Work Digest) has one, but it is still a
 *   union of USER + the user's organizations + their teams, so it spans
 *   multiple namespaces just the same. Both need dedup.
 * - `team-members` is `(owner_type='ORGANIZATION' AND org=O) OR
 *   (owner_type='TEAM' AND team=T)` — two namespaces in one predicate. A user
 *   whose `telemetrySharing.metadata` was `organization` while working an entry
 *   and `team` afterward has a row under each.
 * - `owner` pins exactly one `owner_type` + id per branch, so it is already
 *   single-namespace and must NOT be deduped (two genuinely distinct entries
 *   could otherwise share a base id).
 */
function scopeSpansMultipleOwnerNamespaces(
  scope: TelemetryRollupScope,
): boolean {
  return scope.kind === 'user-global' || scope.kind === 'team-members';
}

/**
 * Collapse per-owner namespace duplicates of the same local Work Entry.
 *
 * Rows are keyed by `(created_by user, un-namespaced client_local_id)`, and the
 * winner is the copy with the most successful turns — org fan-out can begin
 * mid-entry, so the newest namespace is not necessarily the most complete.
 * Ties break on `last_success_at` desc, then `entry_external_id` for
 * determinism, so the selection is stable across requests.
 *
 * NOTE: this picks one copy rather than merging them, so when fan-out began
 * mid-entry the dropped namespace's `artifact_actions`/`external_actions` are
 * not added in and the entry is slightly UNDER-reported. That is deliberate —
 * under-reporting is the safe direction versus the double-count it replaces,
 * and summing counts across namespaces would double-count the overlapping
 * turns that both copies contain.
 *
 * PRECONDITION: Work Entry local ids are globally unique (`randomUUID()` from
 * `createWorkEntry`, and the migration reuses equally-unique chat-tab ids). The
 * key carries no workspace dimension — the query never selects one — so two
 * entries sharing a local id across two cowork workspaces would collapse into
 * one. The known historical exception is `COWORK_HOME_WORKTREE_ID` ('home'),
 * a literal that occupied the worktree slot in every cowork workspace between
 * the cowork and work-entries migrations; rows from that window read
 * `home-<ownerHash>` and do collapse. That under-reports rather than
 * over-reports, so it is left alone — but if a non-UUID entry id is ever
 * introduced, add the (suffix-stripped) workspace `client_local_id` to the key.
 *
 * Exported for direct unit testing; production callers go through
 * {@link getCoworkDeliveryEntriesByUser}.
 */
export function dedupeDeliveryEntriesByLocalEntry(
  rows: readonly DeliveryEntryRaw[],
): DeliveryEntryRaw[] {
  const best = new Map<string, DeliveryEntryRaw>();
  for (const row of rows) {
    const baseId = row.entry_client_local_id.replace(
      CLIENT_ID_NAMESPACE_SUFFIX,
      '',
    );
    const key = `${row.user_external_id ?? ''}\u0000${baseId}`;
    const incumbent = best.get(key);
    if (incumbent === undefined || beatsIncumbent(row, incumbent)) {
      best.set(key, row);
    }
  }
  return Array.from(best.values());
}

/** Ranking for {@link dedupeDeliveryEntriesByLocalEntry}: turns, then recency, then id. */
function beatsIncumbent(
  candidate: DeliveryEntryRaw,
  incumbent: DeliveryEntryRaw,
): boolean {
  const candidateTurns = toSafeInteger(
    candidate.success_turns,
    'deliverySuccessTurns',
  );
  const incumbentTurns = toSafeInteger(
    incumbent.success_turns,
    'deliverySuccessTurns',
  );
  if (candidateTurns !== incumbentTurns) {
    return candidateTurns > incumbentTurns;
  }
  const candidateMs = candidate.last_success_at.getTime();
  const incumbentMs = incumbent.last_success_at.getTime();
  if (candidateMs !== incumbentMs) {
    return candidateMs > incumbentMs;
  }
  return (
    candidate.entry_external_id.localeCompare(incumbent.entry_external_id) < 0
  );
}

/**
 * Per-user count of Cowork shared runs in range, driving the delivery track's
 * shared-run bonus. `SharedRunOwnerType` has the same `USER | TEAM |
 * ORGANIZATION` members as `TelemetryOwnerType`, so `ownerPredicate` composes
 * unchanged and a private share correctly earns nothing under org scope. This
 * is the one place the share namespace is the right join target.
 *
 * Tradeoff: windows on `sr.updated_at` rather than `sr.created_at` to hit the
 * existing `@@index([ownerType, ownerOrganizationId, updatedAt])` (and its
 * user/team siblings). `created_at` is semantically purer, but it has no
 * covering index and would force three new composite indexes plus a migration.
 */
export async function getCoworkSharedRunCountByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardCountRow[]> {
  const rows = await prisma.$queryRaw<UserCountRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COUNT(*)::bigint AS count
    FROM shared_runs sr
    JOIN worktrees w ON w.id = sr.worktree_id
    JOIN workspaces ws ON ws.id = w.workspace_id
    JOIN users u ON u.id = sr.created_by_user_id
    WHERE ${ownerPredicate(scope, 'sr')} ${attributionPredicate('sr', filter)}
      AND ws.workspace_type = 'COWORK'
      AND sr.updated_at >= ${startInclusive} AND sr.updated_at < ${endExclusive}
    GROUP BY u.external_id, u.name`);
  return mapUserCounts(rows);
}

// ---------------------------------------------------------------------------
// Per-user pipeline execution rollup (completed pipeline_runs in range).
//
// Reads only typed/numeric/enum columns of `pipeline_runs` (aliased `r`) joined
// to `users`, reusing the shared owner-scope + attribution predicates. Windows
// on `completed_at` to match the `pr_run_owner_*_completed_idx` indexes and the
// "finished work in range" semantics; in-flight RUNNING runs (null
// `completed_at`) are naturally excluded. Feeds the Detailed-only Pipelines
// breakdown; `agent_step_count` no longer contributes to Impact, which scores
// `getAgentWorkByUser` turns instead.
// ---------------------------------------------------------------------------

interface PipelineStatsByUserRaw {
  user_external_id: string | null;
  user_name: string | null;
  agent_steps: bigint | number | string;
  runs: bigint | number | string;
  succeeded: bigint | number | string;
  failed: bigint | number | string;
  cancelled: bigint | number | string;
  distinct_pipelines: bigint | number | string;
  retries: bigint | number | string;
  avg_run_ms: Prisma.Decimal | number | string | null;
}

export type PipelineStatsByUser = LeaderboardPipelineStatsRow;

export async function getPipelineStatsByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<PipelineStatsByUser[]> {
  const rows = await prisma.$queryRaw<PipelineStatsByUserRaw[]>(Prisma.sql`
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      COALESCE(SUM(r.agent_step_count), 0)::bigint AS agent_steps,
      -- runs = succeeded + failed + cancelled. RUNNING rows have a NULL
      -- completed_at and are excluded by the range predicate below, so this
      -- COUNT(*) never includes in-flight runs. The UI success-rate denominator
      -- (succeeded + failed) relies on this terminal-only invariant.
      COUNT(*)::bigint AS runs,
      (COUNT(*) FILTER (WHERE r.status = 'SUCCESS'))::bigint AS succeeded,
      (COUNT(*) FILTER (WHERE r.status = 'FAILURE'))::bigint AS failed,
      (COUNT(*) FILTER (WHERE r.status = 'CANCELLED'))::bigint AS cancelled,
      COUNT(DISTINCT r.pipeline_id)::bigint AS distinct_pipelines,
      COALESCE(SUM(r.retry_count), 0)::bigint AS retries,
      COALESCE(AVG(r.run_duration_ms), 0)::numeric AS avg_run_ms
    FROM pipeline_runs r
    JOIN users u ON u.id = r.created_by_user_id
    WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      AND r.completed_at >= ${startInclusive} AND r.completed_at < ${endExclusive}
    GROUP BY u.external_id, u.name`);
  return rows.map((row) => ({
    userExternalId: row.user_external_id,
    userName: row.user_name,
    agentSteps: toSafeInteger(row.agent_steps, 'pipelineAgentSteps'),
    runs: toSafeInteger(row.runs, 'pipelineRuns'),
    succeeded: toSafeInteger(row.succeeded, 'pipelineRunsSucceeded'),
    failed: toSafeInteger(row.failed, 'pipelineRunsFailed'),
    cancelled: toSafeInteger(row.cancelled, 'pipelineRunsCancelled'),
    distinctPipelines: toSafeInteger(
      row.distinct_pipelines,
      'pipelineDistinctPipelines',
    ),
    retries: toSafeInteger(row.retries, 'pipelineRetries'),
    avgRunMs: toCostNumber(row.avg_run_ms),
  }));
}

interface AgentWorkByUserRaw {
  user_external_id: string | null;
  user_name: string | null;
  agent_turns: bigint | number | string;
  mutating_actions: bigint | number | string | null;
  orchestration_actions: bigint | number | string | null;
  read_actions: bigint | number | string | null;
}

/**
 * `event_type IN (...)` literals for the primary work event types.
 *
 * These are emitted as raw SQL literals rather than bound parameters so the
 * comparison stays on the enum column and can use the
 * `(owner*, event_type, started_at)` indexes; binding them would force an
 * `event_type::text` cast and a sequential scan (the `getAgentWorkByUser` test
 * asserts that cast is absent for exactly this reason).
 *
 * SAFETY: `Prisma.raw` here is only sound because `PRIMARY_WORK_EVENT_TYPES` is
 * a compile-time constant tuple of enum names — never user input. Do not extend
 * this to any dynamic value; use `Prisma.join([...])` with bound parameters
 * instead (see `feed-hydrate.ts`).
 */
const PRIMARY_WORK_EVENT_TYPE_LITERALS = Prisma.join(
  PRIMARY_WORK_EVENT_TYPES.map((eventType) => Prisma.raw(`'${eventType}'`)),
);

/**
 * Terminal primary agent work in range, with raw tool-category bucket sums.
 * RUNNING is the only excluded status because its tool rows are still changing;
 * failed, cancelled, and interrupted terminal turns still performed real work.
 * Never reads transcript bodies or summaries.
 */
export async function getAgentWorkByUser(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<LeaderboardAgentWorkRow[]> {
  const rows = (await hourlyRollupsServe(startInclusive, endExclusive))
    ? await prisma.$queryRaw<AgentWorkByUserRaw[]>(Prisma.sql`
    WITH turn_counts AS (
      SELECT
        r.created_by_user_id AS created_by_user_id,
        SUM(r.turn_count)::bigint AS agent_turns
      FROM telemetry_turn_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.event_type IN (${PRIMARY_WORK_EVENT_TYPE_LITERALS})
        AND r.status <> 'RUNNING'
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY r.created_by_user_id
    ),
    turn_tools AS (
      SELECT
        r.created_by_user_id AS created_by_user_id,
        COALESCE(SUM(r.tool_count) FILTER (
          WHERE r.tool_category IN ${AGENT_WORK_MUTATING_TOOL_CATEGORIES}
        ), 0)::bigint AS mutating_actions,
        COALESCE(SUM(r.tool_count) FILTER (
          WHERE r.tool_category IN ${AGENT_WORK_ORCHESTRATION_TOOL_CATEGORIES}
        ), 0)::bigint AS orchestration_actions,
        COALESCE(SUM(r.tool_count) FILTER (
          WHERE r.tool_category IN ${AGENT_WORK_READ_TOOL_CATEGORIES}
        ), 0)::bigint AS read_actions
      FROM telemetry_tool_hourly_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.event_type IN (${PRIMARY_WORK_EVENT_TYPE_LITERALS})
        AND r.status <> 'RUNNING'
        AND r.hour >= ${startInclusive} AND r.hour < ${endExclusive}
      GROUP BY r.created_by_user_id
    )
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      c.agent_turns AS agent_turns,
      COALESCE(tt.mutating_actions, 0)::bigint AS mutating_actions,
      COALESCE(tt.orchestration_actions, 0)::bigint AS orchestration_actions,
      COALESCE(tt.read_actions, 0)::bigint AS read_actions
    FROM turn_counts c
    JOIN users u ON u.id = c.created_by_user_id
    LEFT JOIN turn_tools tt ON tt.created_by_user_id = c.created_by_user_id`)
    : await prisma.$queryRaw<AgentWorkByUserRaw[]>(Prisma.sql`
    WITH scoped_turns AS (
      SELECT t.id AS turn_id, t.created_by_user_id AS created_by_user_id
      FROM transcript_turns t
      WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
        AND t.event_type IN (${PRIMARY_WORK_EVENT_TYPE_LITERALS})
        AND t.status <> 'RUNNING'
        AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    ),
    turn_counts AS (
      SELECT
        s.created_by_user_id AS created_by_user_id,
        COUNT(*)::bigint AS agent_turns
      FROM scoped_turns s
      GROUP BY s.created_by_user_id
    ),
    turn_tools AS (
      SELECT
        s.created_by_user_id AS created_by_user_id,
        COALESCE(SUM(tc.count) FILTER (
          WHERE tc.tool_category IN ${AGENT_WORK_MUTATING_TOOL_CATEGORIES}
        ), 0)::bigint AS mutating_actions,
        COALESCE(SUM(tc.count) FILTER (
          WHERE tc.tool_category IN ${AGENT_WORK_ORCHESTRATION_TOOL_CATEGORIES}
        ), 0)::bigint AS orchestration_actions,
        COALESCE(SUM(tc.count) FILTER (
          WHERE tc.tool_category IN ${AGENT_WORK_READ_TOOL_CATEGORIES}
        ), 0)::bigint AS read_actions
      FROM scoped_turns s
      JOIN transcript_turn_tool_counts tc ON tc.transcript_turn_id = s.turn_id
      GROUP BY s.created_by_user_id
    )
    SELECT
      u.external_id AS user_external_id,
      u.name AS user_name,
      c.agent_turns AS agent_turns,
      COALESCE(tt.mutating_actions, 0)::bigint AS mutating_actions,
      COALESCE(tt.orchestration_actions, 0)::bigint AS orchestration_actions,
      COALESCE(tt.read_actions, 0)::bigint AS read_actions
    FROM turn_counts c
    JOIN users u ON u.id = c.created_by_user_id
    LEFT JOIN turn_tools tt ON tt.created_by_user_id = c.created_by_user_id`);

  return rows.map((row) => ({
    userExternalId: row.user_external_id,
    userName: row.user_name,
    agentTurns: toSafeInteger(row.agent_turns, 'agentTurns'),
    mutatingActions: toSafeInteger(
      row.mutating_actions,
      'agentMutatingActions',
    ),
    orchestrationActions: toSafeInteger(
      row.orchestration_actions,
      'agentOrchestrationActions',
    ),
    readActions: toSafeInteger(row.read_actions, 'agentReadActions'),
  }));
}

// ---------------------------------------------------------------------------
// Pipeline metrics derived from pipeline_agent_turn turns.
// ---------------------------------------------------------------------------

interface PipelineUsageRaw {
  client_pipeline_id: string;
  pipeline_name: string | null;
  run_count: bigint | number | string;
  turn_count: bigint | number | string;
  agent_time_ms: bigint | number | string;
  total_cost_usd: Prisma.Decimal | number | string | null;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
}

export interface PipelineUsage {
  clientPipelineId: string;
  pipelineName: string | null;
  runCount: number;
  turnCount: number;
  agentTimeMs: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export async function getPipelineUsage(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  filter?: TelemetryRollupFilter,
): Promise<PipelineUsage[]> {
  const rows = await prisma.$queryRaw<PipelineUsageRaw[]>(Prisma.sql`
    SELECT
      t.client_pipeline_id AS client_pipeline_id,
      (SELECT pr.pipeline_name
         FROM pipeline_runs pr
        WHERE pr.pipeline_id = t.client_pipeline_id
          AND ${ownerPredicate(scope, 'pr')}
        ORDER BY pr.started_at DESC
        LIMIT 1) AS pipeline_name,
      COUNT(DISTINCT t.client_pipeline_execution_id)::bigint AS run_count,
      COUNT(*)::bigint AS turn_count,
      COALESCE(SUM(t.duration_ms), 0)::bigint AS agent_time_ms,
      COALESCE(SUM(t.total_cost_usd), 0)::numeric AS total_cost_usd,
      COALESCE(SUM(t.input_tokens), 0)::bigint AS input_tokens,
      COALESCE(SUM(t.output_tokens), 0)::bigint AS output_tokens
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      AND t.event_type = 'PIPELINE_AGENT_TURN'
      AND t.client_pipeline_id IS NOT NULL
      AND t.started_at >= ${startInclusive} AND t.started_at < ${endExclusive}
    GROUP BY t.client_pipeline_id
    ORDER BY total_cost_usd DESC`);
  return rows.map((row) => ({
    clientPipelineId: row.client_pipeline_id,
    pipelineName: row.pipeline_name?.trim() || null,
    runCount: toSafeInteger(row.run_count, 'runCount'),
    turnCount: toSafeInteger(row.turn_count, 'turnCount'),
    agentTimeMs: toSafeInteger(row.agent_time_ms, 'agentTimeMs'),
    totalCostUsd: toCostNumber(row.total_cost_usd),
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
  }));
}

// ---------------------------------------------------------------------------
// Most-expensive runs (top-N by cost) for the click-through panel.
// ---------------------------------------------------------------------------

interface ExpensiveRunRaw {
  worktree_external_id: string;
  session_key: string;
  turn_count: bigint | number | string;
  label: string;
  provider: string;
  model: string | null;
  total_cost_usd: Prisma.Decimal | number | string | null;
  started_at: Date;
  branch_name: string;
  pr_url: string | null;
  author_name: string | null;
  status: string;
  event_type: string;
  duration_ms: bigint | number | string | null;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
}

export interface ExpensiveRun {
  worktreeExternalId: string;
  /**
   * Raw session grouping key: `COALESCE(client_chat_id, external_id::text)`.
   * Never null — `external_id` is `NOT NULL`, so the COALESCE always resolves
   * to a value even for helper one-shot turns where `client_chat_id IS NULL`
   * (in which case this holds the turn's `external_id`, not a chat id).
   */
  sessionKey: string;
  turnCount: number;
  label: string;
  provider: string;
  model: string | null;
  totalCostUsd: number;
  startedAt: Date;
  branchName: string;
  prUrl: string | null;
  authorName: string | null;
  status: string;
  eventType: string;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
}

/**
 * {@link getMostExpensiveRuns} from the session rollup, with the same result.
 *
 * A session rollup row covers all of a session's turns for one owner and
 * author. A session qualifies only if one of its rows has a turn in the
 * window, so candidates are rows with `last >= start` and `first < end`.
 * When the session's latest turn is before `end`, its rolled-up totals are
 * exactly the raw "turns before end" totals. A session with turns on both
 * sides of `end` (none when the range ends now) is summed from its raw turns.
 */
function queryMostExpensiveRunsFromRollups(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  limit: number,
  filter?: TelemetryRollupFilter,
): Promise<ExpensiveRunRaw[]> {
  return prisma.$queryRaw<ExpensiveRunRaw[]>(Prisma.sql`
    WITH candidates AS (
      SELECT r.*
      FROM telemetry_session_rollups r
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
        AND r.last_started_at >= ${startInclusive}
        AND r.first_started_at < ${endExclusive}
    ),
    sessions AS (
      -- A row alone in its session is the whole session.
      SELECT
        c.worktree_id AS worktree_id,
        c.session_key AS session_key,
        c.turn_count AS turn_count,
        c.total_cost_usd::numeric AS total_cost_usd,
        c.input_tokens AS input_tokens,
        c.output_tokens AS output_tokens,
        CASE WHEN c.duration_ms_count > 0 THEN c.duration_ms_sum END AS duration_ms,
        c.last_started_at AS started_at,
        c.created_by_user_id AS created_by_user_id
      FROM candidates c
      WHERE c.session_rows = 1
      UNION ALL
      -- A session shared by owners or authors sums its rows in scope,
      -- including rows with no turn in the window.
      SELECT
        r.worktree_id,
        r.session_key,
        SUM(r.turn_count)::bigint,
        SUM(r.total_cost_usd)::numeric,
        SUM(r.input_tokens)::bigint,
        SUM(r.output_tokens)::bigint,
        CASE WHEN SUM(r.duration_ms_count) > 0 THEN SUM(r.duration_ms_sum) END::bigint,
        MAX(r.last_started_at),
        MIN(r.created_by_user_id)
      FROM telemetry_session_rollups r
      JOIN (
        SELECT DISTINCT c.worktree_id, c.session_key
        FROM candidates c WHERE c.session_rows > 1
      ) m ON m.worktree_id = r.worktree_id AND m.session_key = r.session_key
      WHERE ${ownerPredicate(scope, 'r')} ${attributionPredicate('r', filter)}
      GROUP BY r.worktree_id, r.session_key
    ),
    straddling AS (
      SELECT
        t.worktree_id AS worktree_id,
        COALESCE(t.client_chat_id, t.external_id::text) AS session_key,
        COUNT(*)::bigint AS turn_count,
        COALESCE(SUM(t.total_cost_usd), 0)::numeric AS total_cost_usd,
        COALESCE(SUM(t.input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(t.output_tokens), 0)::bigint AS output_tokens,
        SUM(t.duration_ms)::bigint AS duration_ms,
        MAX(t.started_at) AS started_at,
        MIN(t.created_by_user_id) AS created_by_user_id
      FROM sessions s
      JOIN transcript_turns t
        ON t.worktree_id = s.worktree_id
        AND COALESCE(t.client_chat_id, t.external_id::text) = s.session_key
      WHERE s.started_at >= ${endExclusive}
        AND ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
        AND t.started_at < ${endExclusive}
      GROUP BY t.worktree_id, COALESCE(t.client_chat_id, t.external_id::text)
      HAVING bool_or(t.started_at >= ${startInclusive})
    ),
    agg AS (
      SELECT * FROM (
        SELECT * FROM sessions WHERE started_at < ${endExclusive}
        UNION ALL
        SELECT * FROM straddling
      ) a
      WHERE a.total_cost_usd > 0
      ORDER BY a.total_cost_usd DESC, a.session_key
      LIMIT ${limit}
    )
    SELECT
      w.external_id AS worktree_external_id,
      agg.session_key AS session_key,
      agg.turn_count AS turn_count,
      agg.total_cost_usd AS total_cost_usd,
      agg.input_tokens AS input_tokens,
      agg.output_tokens AS output_tokens,
      agg.duration_ms AS duration_ms,
      agg.started_at AS started_at,
      w.branch_name AS branch_name,
      pr.pr_url AS pr_url,
      u.name AS author_name,
      latest.label AS label,
      latest.status AS status,
      latest.event_type AS event_type,
      latest.provider AS provider,
      latest.model AS model
    FROM agg
    JOIN worktrees w ON w.id = agg.worktree_id
    JOIN users u ON u.id = agg.created_by_user_id
    -- Display metadata from the session's latest turn before the range end,
    -- as the raw query takes it. agg.started_at is that turn's start, so the
    -- (worktree_id, started_at) index finds it directly.
    JOIN LATERAL (
      SELECT t.label, t.status, t.event_type, t.provider, t.model
      FROM transcript_turns t
      WHERE t.worktree_id = agg.worktree_id
        AND t.started_at = agg.started_at
        AND COALESCE(t.client_chat_id, t.external_id::text) = agg.session_key
        AND ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
      ORDER BY t.id DESC
      LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT wpr.pr_url
      FROM worktree_pull_requests wpr
      WHERE wpr.worktree_id = agg.worktree_id
      ORDER BY wpr.updated_at DESC
      LIMIT 1
    ) pr ON true
    ORDER BY agg.total_cost_usd DESC, agg.session_key`);
}

/**
 * Top-N most-expensive *sessions* (not individual turns) for the click-through
 * panel, matching the activity feed's "agent session" grain.
 *
 * A "session" groups turns by `(worktree_id, COALESCE(client_chat_id,
 * external_id))`. Helper one-shot turns (`client_chat_id IS NULL` — Worktree
 * Summary, PR Generation, Branch Naming, etc.) key on their `external_id` and so
 * each form a singleton 1-turn session rather than being dropped.
 *
 * Cost/token/duration are summed across all of a session's turns up to
 * `endExclusive` (lifetime up to the range end, no lower bound), so a session
 * that straddles the range boundary is displayed at its full lifetime cost —
 * this is what makes the panel line up with the feed's session total. The range
 * selector only decides *which* sessions appear: a session qualifies if it has a
 * turn whose `started_at` falls in `[startInclusive, endExclusive)`. Note this
 * windows on `started_at` (the rollup convention) whereas the feed windows on
 * `completed_at`, and panel cost = lifetime up to `endExclusive` can differ from
 * the feed's `completed_at <= asOf` snapshot for a historical window; they match
 * when the range end ≈ now (the default "last N days" ranges).
 */
export async function getMostExpensiveRuns(
  scope: TelemetryRollupScope,
  startInclusive: Date,
  endExclusive: Date,
  limit: number,
  filter?: TelemetryRollupFilter,
): Promise<ExpensiveRun[]> {
  const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const rows = (await hourlyRollupsServe(startInclusive, endExclusive))
    ? await queryMostExpensiveRunsFromRollups(
        scope,
        startInclusive,
        endExclusive,
        boundedLimit,
        filter,
      )
    : await prisma.$queryRaw<ExpensiveRunRaw[]>(Prisma.sql`
    WITH scoped_all AS (
      SELECT
        t.worktree_id AS worktree_id,
        w.external_id AS worktree_external_id,
        w.branch_name AS branch_name,
        -- external_id is uuid and client_chat_id is varchar; cast the uuid to
        -- text so COALESCE has a single common type (Postgres has no implicit
        -- varchar<->uuid cast and would otherwise error at plan time). The
        -- resulting session_key is always text, matching sessionKey: string.
        COALESCE(t.client_chat_id, t.external_id::text) AS session_key,
        t.total_cost_usd AS total_cost_usd,
        t.input_tokens AS input_tokens,
        t.output_tokens AS output_tokens,
        t.duration_ms AS duration_ms,
        t.started_at AS started_at,
        t.completed_at AS completed_at,
        t.id AS id,
        t.label AS label,
        t.status AS status,
        t.event_type AS event_type,
        t.provider AS provider,
        t.model AS model,
        t.created_by_user_id AS created_by_user_id
      FROM transcript_turns t
      JOIN worktrees w ON w.id = t.worktree_id
      WHERE ${ownerPredicate(scope, 't')} ${attributionPredicate('t', filter)}
        -- Bound on started_at (the rollup windowing convention), NOT
        -- completed_at: completed_at is nullable, so filtering on it would
        -- silently drop in-flight turns and make session qualification depend
        -- on completion — contradicting the docstring, which qualifies purely
        -- on started_at falling in the window.
        AND t.started_at < ${endExclusive}
    ),
    in_window AS (
      SELECT DISTINCT worktree_id, session_key
      FROM scoped_all
      WHERE started_at >= ${startInclusive} AND started_at < ${endExclusive}
    ),
    agg AS (
      SELECT
        s.worktree_id AS worktree_id,
        s.worktree_external_id AS worktree_external_id,
        s.branch_name AS branch_name,
        s.session_key AS session_key,
        COUNT(*)::bigint AS turn_count,
        COALESCE(SUM(s.total_cost_usd), 0)::numeric AS total_cost_usd,
        COALESCE(SUM(s.input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(s.output_tokens), 0)::bigint AS output_tokens,
        -- No COALESCE-to-0 here: SUM returns NULL only when every turn's
        -- duration is unrecorded, which the contract (durationMs: number|null)
        -- surfaces as "unrecorded" rather than a misleading "0s".
        SUM(s.duration_ms)::bigint AS duration_ms,
        MAX(s.started_at) AS started_at,
        -- Arbitrary tiebreak: a session groups on (worktree_id, session_key),
        -- which in practice is single-user, so MIN just picks that one user.
        MIN(s.created_by_user_id) AS created_by_user_id
      FROM scoped_all s
      JOIN in_window iw
        ON iw.worktree_id = s.worktree_id AND iw.session_key = s.session_key
      GROUP BY s.worktree_id, s.worktree_external_id, s.branch_name, s.session_key
      HAVING COALESCE(SUM(s.total_cost_usd), 0) > 0
      -- session_key tiebreak makes the top-N selection deterministic when
      -- multiple sessions have equal summed cost.
      ORDER BY total_cost_usd DESC, session_key
      LIMIT ${boundedLimit}
    ),
    latest AS (
      SELECT DISTINCT ON (s.worktree_id, s.session_key)
        s.worktree_id AS worktree_id,
        s.session_key AS session_key,
        s.label AS label,
        s.status AS status,
        s.event_type AS event_type,
        s.provider AS provider,
        s.model AS model
      FROM scoped_all s
      JOIN agg
        ON agg.worktree_id = s.worktree_id AND agg.session_key = s.session_key
      -- Order by started_at (not completed_at) so display metadata comes from
      -- the same turn that MAX(started_at) reports. Ordering by completed_at
      -- NULLS LAST would prefer an older *completed* turn over a newer in-flight
      -- one, showing a stale settled status for a currently-running session.
      ORDER BY s.worktree_id, s.session_key, s.started_at DESC, s.id DESC
    )
    SELECT
      agg.worktree_external_id AS worktree_external_id,
      agg.session_key AS session_key,
      agg.turn_count AS turn_count,
      agg.total_cost_usd AS total_cost_usd,
      agg.input_tokens AS input_tokens,
      agg.output_tokens AS output_tokens,
      agg.duration_ms AS duration_ms,
      agg.started_at AS started_at,
      agg.branch_name AS branch_name,
      pr.pr_url AS pr_url,
      u.name AS author_name,
      latest.label AS label,
      latest.status AS status,
      latest.event_type AS event_type,
      latest.provider AS provider,
      latest.model AS model
    FROM agg
    JOIN latest
      ON latest.worktree_id = agg.worktree_id AND latest.session_key = agg.session_key
    -- Safe INNER JOIN: created_by_user_id is NOT NULL with onDelete: Cascade,
    -- so no transcript_turn can outlive its user and no rows are dropped.
    JOIN users u ON u.id = agg.created_by_user_id
    LEFT JOIN LATERAL (
      SELECT wpr.pr_url
      FROM worktree_pull_requests wpr
      WHERE wpr.worktree_id = agg.worktree_id
      ORDER BY wpr.updated_at DESC
      LIMIT 1
    ) pr ON true
    ORDER BY agg.total_cost_usd DESC, agg.session_key`);
  return rows.map((row) => ({
    worktreeExternalId: row.worktree_external_id,
    sessionKey: row.session_key,
    turnCount: toSafeInteger(row.turn_count, 'turnCount'),
    label: row.label,
    provider: row.provider,
    model: row.model,
    totalCostUsd: toCostNumber(row.total_cost_usd),
    startedAt: row.started_at,
    branchName: row.branch_name,
    prUrl: row.pr_url,
    authorName: row.author_name,
    status: row.status,
    eventType: row.event_type,
    durationMs:
      row.duration_ms === null
        ? null
        : toSafeInteger(row.duration_ms, 'durationMs'),
    inputTokens: toSafeInteger(row.input_tokens, 'inputTokens'),
    outputTokens: toSafeInteger(row.output_tokens, 'outputTokens'),
  }));
}
