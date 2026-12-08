import { resolveOrgTelemetryScope } from './org-telemetry-scope';
// ---------------------------------------------------------------------------
// Team usage & cost dashboard service (CAN-377).
//
// Resolves the viewer's membership, enforces the org-configurable
// `usageStatsMinRole` threshold, builds an owner-scoped (org-wide or sub-team)
// rollup scope plus an optional attribution-user filter, then assembles the
// serializable `TeamUsageResponse` from the plaintext telemetry rollups. No
// encrypted body or summary is ever read.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import {
  computeBilledCostBuckets,
  summarizeSubscriptionsByPlan,
} from '@/lib/telemetry/billed-cost';
import {
  getActiveSubscriptionAccountMonths,
  getAutoRoutingSavings,
  getCostByModelByBucket,
  getCostByProviderByBucket,
  getOpenedPullRequestCount,
  getMostExpensiveRuns,
  getPipelineUsage,
  getPlanCount,
  getTokensByModelByBucket,
  getTokensByProviderByBucket,
  getToolCategoryTotals,
  getTurnEventStatusCounts,
  getTurnTotals,
  getWorktreeCount,
  type CostKeyBucket,
  type TelemetryRollupFilter,
  type TelemetryRollupScope,
  type TokenKeyBucket,
} from '@/lib/telemetry/telemetry-rollup';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  computeUserImpactBuckets,
  computeUserLeaderboard,
} from '@/lib/telemetry/impact-score';
import { loadLeaderboardInput } from '@/lib/telemetry/leaderboard-input';
import { widenToWholeHours } from '@/lib/telemetry/hourly-rollups';
import {
  createConcurrencyGate,
  defaultQueryConcurrency,
} from '@/lib/concurrency';
import { canViewUsageStats } from './team-permissions';
import {
  requireMembership,
  resolveOrgMember,
  resolveSubTeam,
  resolveTeamMemberUserIds,
  resolveUsageStatsMinRole,
  TeamServiceError,
} from './team-service';
import {
  TELEMETRY_TIME_GRANULARITIES,
  type TeamUsageRequestParams,
  type TeamUsageResponse,
  type TelemetryCostBucket,
  type TelemetryHeadlineCard,
  type TelemetryTimeGranularity,
  type TelemetryTokenBucket,
  type TelemetryUsageGroupBy,
  type TelemetryUsageScope,
} from '@canopy/protocol/telemetry';

/** Number of top-cost runs surfaced in the most-expensive panel. */
const MOST_EXPENSIVE_RUN_LIMIT = 10;

/** Default reporting window (days) when the request omits an explicit range. */
const DEFAULT_RANGE_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isUsageScope(value: string): value is TelemetryUsageScope {
  return value === 'organization' || value === 'team';
}

function isGranularity(value: string): value is TelemetryTimeGranularity {
  return value === 'hour' || value === 'day' || value === 'week';
}

function isGroupBy(value: string): value is TelemetryUsageGroupBy {
  return (
    value === 'user' ||
    value === 'model' ||
    value === 'provider' ||
    value === 'pipeline' ||
    value === 'worktree'
  );
}

/**
 * Parse the usage dashboard query string into validated params. Defaults to an
 * org-wide, day-granularity, trailing-30-day window. `now` is injectable so the
 * default window is deterministic in tests.
 */
export function parseTeamUsageParams(
  searchParams: URLSearchParams,
  now: Date = new Date(),
): TeamUsageRequestParams {
  const scopeRaw = searchParams.get('scope') ?? 'organization';
  if (!isUsageScope(scopeRaw)) {
    throw new TeamServiceError(400, 'Invalid scope');
  }

  const teamId = searchParams.get('teamId') ?? undefined;
  if (scopeRaw === 'team' && !teamId) {
    throw new TeamServiceError(400, 'teamId is required for team scope');
  }

  const granularityRaw = searchParams.get('granularity') ?? 'day';
  if (!isGranularity(granularityRaw)) {
    throw new TeamServiceError(
      400,
      `granularity must be one of ${TELEMETRY_TIME_GRANULARITIES.join(', ')}`,
    );
  }

  const groupByRaw = searchParams.get('groupBy');
  let groupBy: TelemetryUsageGroupBy | undefined;
  if (groupByRaw !== null) {
    if (!isGroupBy(groupByRaw)) {
      throw new TeamServiceError(400, 'Invalid groupBy');
    }
    groupBy = groupByRaw;
  }

  const endIso = searchParams.get('end') ?? now.toISOString();
  const startIso =
    searchParams.get('start') ??
    new Date(now.getTime() - DEFAULT_RANGE_DAYS * MS_PER_DAY).toISOString();

  return {
    scope: scopeRaw,
    teamId,
    granularity: granularityRaw,
    startIso,
    endIso,
    userId: searchParams.get('userId') ?? undefined,
    groupBy,
  };
}

function tokenBucketToDto(bucket: TokenKeyBucket): TelemetryTokenBucket {
  return {
    bucketStartIso: bucket.bucket.toISOString(),
    key: bucket.key,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadInputTokens: bucket.cacheReadInputTokens,
    cacheCreationInputTokens: bucket.cacheCreationInputTokens,
  };
}

function costBucketToDto(bucket: CostKeyBucket): TelemetryCostBucket {
  return {
    bucketStartIso: bucket.bucket.toISOString(),
    key: bucket.key,
    totalCostUsd: bucket.totalCostUsd,
  };
}

/** Headline cards render three per row on the dashboard and profile grids. */
const HEADLINE_GRID_COLUMNS = 3;

/**
 * Cards that give up their slot, first to last, when the candidate list would
 * leave a partial last row. Tokens go first: Observed usage already reports
 * volume in dollars, and the Tokens tab carries the full breakdown.
 */
const HEADLINE_TRIM_ORDER: readonly string[] = ['totalTokens', 'worktrees'];

/**
 * Choose which candidate headline cards to show, preserving their order.
 *
 * Auto savings replaces subscription savings: both read "Savings (est.)"
 * against different baselines and don't add up, and Auto savings is the one
 * an admin can act on. Subscription savings stays in the breakdown table.
 * The rest are then trimmed to whole rows of {@link HEADLINE_GRID_COLUMNS}.
 */
function selectHeadlineCards(
  candidates: readonly TelemetryHeadlineCard[],
): TelemetryHeadlineCard[] {
  const hasAutoSavings = candidates.some(
    (card) => card.key === 'autoRoutingSavingsUsd',
  );
  const cards = hasAutoSavings
    ? candidates.filter((card) => card.key !== 'savingsUsd')
    : [...candidates];
  const dropped = new Set<string>();
  for (const key of HEADLINE_TRIM_ORDER) {
    if ((cards.length - dropped.size) % HEADLINE_GRID_COLUMNS === 0) break;
    if (cards.some((card) => card.key === key)) dropped.add(key);
  }
  return cards.filter((card) => !dropped.has(card.key));
}

/**
 * Resolve the viewer's membership, enforce the usage-stats threshold, build the
 * scope/filter and assemble the dashboard payload. Throws `TeamServiceError`.
 */
export async function getTeamUsage(
  user: { id: number } & Partial<BrowserFeatureFlagUser>,
  orgId: string,
  params: TeamUsageRequestParams,
): Promise<TeamUsageResponse> {
  const membership = await requireMembership(user.id, orgId);
  if (
    membership.isPersonal &&
    (params.scope === 'team' || params.teamId || params.userId)
  ) {
    throw new TeamServiceError(
      400,
      'Personal statistics do not support team or member filters',
    );
  }
  const minRole = await resolveUsageStatsMinRole(membership.orgId);
  if (!canViewUsageStats(membership.role, minRole)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view usage statistics',
    );
  }

  // Production browser callers always carry an email. A missing identity is
  // treated as disabled so an internal caller can never bypass rollout
  // targeting by passing only a database id.
  const autoRoutingEnabled =
    typeof user.email === 'string' && user.email.length > 0
      ? await isModelRoutingEnabledForBrowserUser({
          ...user,
          email: user.email,
        })
      : false;

  const requestedStart = new Date(params.startIso);
  const requestedEnd = new Date(params.endIso);
  if (
    Number.isNaN(requestedStart.getTime()) ||
    Number.isNaN(requestedEnd.getTime()) ||
    requestedStart.getTime() >= requestedEnd.getTime()
  ) {
    throw new TeamServiceError(400, 'Invalid time range');
  }
  // Whole hours let the hourly rollups answer instead of every turn in the
  // range. The response's `range` reports the widened window.
  const { start, end } = widenToWholeHours(requestedStart, requestedEnd);

  // Build the owner-scoped rollup scope.
  let scope: TelemetryRollupScope;
  let teamExternalId: string | null = null;
  if (params.scope === 'team') {
    if (!params.teamId) {
      throw new TeamServiceError(400, 'teamId is required for team scope');
    }
    const team = await resolveSubTeam(membership.orgId, params.teamId);
    // Team scope = the activity of that team's members (union of ORGANIZATION-
    // and TEAM-shared records they authored). An empty team resolves to empty
    // rollups rather than throwing.
    const memberUserIds = await resolveTeamMemberUserIds(team.id);
    scope = {
      kind: 'team-members',
      ownerOrganizationId: membership.orgId,
      ownerOrganizationTeamId: team.id,
      memberUserIds,
    };
    teamExternalId = params.teamId;
  } else {
    scope = resolveOrgTelemetryScope(membership);
  }

  // Optional attribution-user filter (must be a member of this org).
  let filter: TelemetryRollupFilter | undefined;
  let filterUserExternalId: string | null = null;
  if (params.userId) {
    const member = await resolveOrgMember(membership.orgId, params.userId);
    filter = { attributionUserId: member.userId };
    filterUserExternalId = params.userId;
  }

  // Prior comparison window of equal length, immediately preceding the range.
  const windowMs = end.getTime() - start.getTime();
  const priorStart = new Date(start.getTime() - windowMs);
  const gate = createConcurrencyGate(defaultQueryConcurrency());

  const [
    currentTotals,
    priorTotals,
    tokensByProvider,
    tokensByModel,
    costByProvider,
    costByModel,
    toolCategoryTotals,
    eventTypeStatusCounts,
    pipelines,
    mostExpensiveRuns,
    worktreeCount,
    planCount,
    pullRequestCount,
    priorWorktreeCount,
    priorPlanCount,
    priorPullRequestCount,
    leaderboardInput,
    currentAccountMonths,
    priorAccountMonths,
    planPriceOverrideRows,
    currentAutoRoutingSavings,
    priorAutoRoutingSavings,
  ] = await Promise.all([
    gate.run(() => getTurnTotals(scope, start, end, filter)),
    gate.run(() => getTurnTotals(scope, priorStart, start, filter)),
    gate.run(() =>
      getTokensByProviderByBucket(
        scope,
        start,
        end,
        params.granularity,
        filter,
      ),
    ),
    gate.run(() =>
      getTokensByModelByBucket(scope, start, end, params.granularity, filter),
    ),
    gate.run(() =>
      getCostByProviderByBucket(scope, start, end, params.granularity, filter),
    ),
    gate.run(() =>
      getCostByModelByBucket(scope, start, end, params.granularity, filter),
    ),
    gate.run(() => getToolCategoryTotals(scope, start, end, filter)),
    gate.run(() => getTurnEventStatusCounts(scope, start, end, filter)),
    gate.run(() => getPipelineUsage(scope, start, end, filter)),
    gate.run(() =>
      getMostExpensiveRuns(scope, start, end, MOST_EXPENSIVE_RUN_LIMIT, filter),
    ),
    gate.run(() => getWorktreeCount(scope, start, end, filter)),
    gate.run(() => getPlanCount(scope, start, end, filter)),
    gate.run(() => getOpenedPullRequestCount(scope, start, end, filter)),
    gate.run(() => getWorktreeCount(scope, priorStart, start, filter)),
    gate.run(() => getPlanCount(scope, priorStart, start, filter)),
    gate.run(() => getOpenedPullRequestCount(scope, priorStart, start, filter)),
    loadLeaderboardInput(scope, start, end, filter, gate),
    gate.run(() =>
      getActiveSubscriptionAccountMonths(scope, start, end, filter),
    ),
    gate.run(() =>
      getActiveSubscriptionAccountMonths(scope, priorStart, start, filter),
    ),
    membership.isPersonal
      ? Promise.resolve([])
      : gate.run(() =>
          prisma.organizationPlanPriceOverride.findMany({
            where: { organizationId: membership.orgId },
            select: { planKey: true, monthlyPriceUsd: true },
          }),
        ),
    autoRoutingEnabled
      ? gate.run(() => getAutoRoutingSavings(scope, start, end, filter))
      : Promise.resolve(null),
    autoRoutingEnabled
      ? gate.run(() => getAutoRoutingSavings(scope, priorStart, start, filter))
      : Promise.resolve(null),
  ]);

  // Estimated subscription billing. Org-level price overrides apply even to
  // team-scoped views. When no subscription accounts were attributed in the
  // range there is nothing to bill — omit the block and the two headline cards
  // entirely so the UI shows an honest observed-only state.
  const planPriceOverrides = new Map<string, number>(
    (membership.isPersonal ? [] : planPriceOverrideRows).map((row) => [
      row.planKey,
      row.monthlyPriceUsd.toNumber(),
    ]),
  );
  const currentBilled = computeBilledCostBuckets({
    accountMonths: currentAccountMonths,
    overrides: planPriceOverrides,
    rangeStart: start,
    rangeEnd: end,
    granularity: params.granularity,
  });
  const priorBilled = computeBilledCostBuckets({
    accountMonths: priorAccountMonths,
    overrides: planPriceOverrides,
    rangeStart: priorStart,
    rangeEnd: start,
    granularity: params.granularity,
  });
  const hasAttributedAccounts = currentAccountMonths.length > 0;
  const billedCost: TeamUsageResponse['billedCost'] = hasAttributedAccounts
    ? {
        byBucket: currentBilled.byBucket,
        totalUsd: currentBilled.totalUsd,
        previousTotalUsd: priorBilled.totalUsd,
        savingsUsd: currentTotals.totalCostUsd - currentBilled.totalUsd,
        plans: summarizeSubscriptionsByPlan({
          accountMonths: currentAccountMonths,
          overrides: planPriceOverrides,
          rangeStart: start,
          rangeEnd: end,
          granularity: params.granularity,
        }),
        unpricedAccountCount: currentBilled.unpricedAccountCount,
      }
    : undefined;

  const byUser = computeUserLeaderboard(leaderboardInput);

  // Aggregated Team Impact over time: per-person impact bucketed at two
  // anchors — merged PRs at merge time and Cowork Work Entries at their last
  // in-range activity. For anyone with at least one placeable anchor, their
  // buckets sum to their leaderboard `impactScore` (that scaling keeps the
  // execution / agent-work / shared-run bonus ride-along intact).
  //
  // The chart and the leaderboard are NOT guaranteed to agree in total. A user
  // with neither a placeable in-window merge nor a scoring Work Entry has
  // nowhere to place their points and contributes nothing here — see
  // `computeUserImpactBuckets`. Since agent work is scored for the whole chat
  // cohort (not just pipeline users), that is no longer a rare edge case: any
  // chat-only user earns a leaderboard score while charting zero. Treat the
  // leaderboard as authoritative for totals and the chart as a
  // placeable-over-time view.
  const impactByUser = computeUserImpactBuckets({
    prRows: leaderboardInput.mergedPrRows,
    deliveryRows: leaderboardInput.deliveryEntries,
    leaderboardRows: byUser,
    granularity: params.granularity,
  });

  // Money metrics lead the grid: observed usage, then the billing-scoped
  // cards, so "observed / subscription cost / savings" own the top row.
  const billedHeadlineCards: TelemetryHeadlineCard[] = billedCost
    ? [
        {
          key: 'billedCostUsd',
          label: 'Subscription cost (est.)',
          value: billedCost.totalUsd,
          previousValue: billedCost.previousTotalUsd,
          unit: 'currency',
        },
        {
          key: 'savingsUsd',
          label: 'Savings (est.)',
          value: billedCost.savingsUsd,
          previousValue: priorTotals.totalCostUsd - priorBilled.totalUsd,
          unit: 'currency',
        },
      ]
    : [];

  // Third billing-scoped card, placed on the second row. It exists only when
  // billing applies, which is exactly what keeps the grid clean: six cards
  // (2x3) with no billing, nine cards (3x3) with billing.
  const priorSubscriptionCount = new Set(
    priorAccountMonths.map((account) => account.accountKey),
  ).size;
  const subscriptionHeadlineCards: TelemetryHeadlineCard[] = billedCost
    ? [
        {
          key: 'subscriptions',
          label: 'Subscriptions',
          value: billedCost.plans.reduce(
            (sum, plan) => sum + plan.accountCount,
            0,
          ),
          previousValue: priorSubscriptionCount,
          unit: 'count',
        },
      ]
    : [];

  // When Auto cost more than the usual model, the period saved nothing: show
  // $0.00 rather than negative savings. Clamp the period total, never per turn,
  // so a costly turn still offsets a cheap one. The cost rows keep both sides.
  const clampSavings = (value: number | null | undefined): number | null =>
    value == null ? null : Math.max(0, value);
  const autoRoutingSavings: TeamUsageResponse['autoRoutingSavings'] =
    currentAutoRoutingSavings !== null &&
    currentAutoRoutingSavings.autoTurnCount > 0
      ? {
          ...currentAutoRoutingSavings,
          netEstimatedSavingsUsd: clampSavings(
            currentAutoRoutingSavings.netEstimatedSavingsUsd,
          ),
          previousNetEstimatedSavingsUsd: clampSavings(
            priorAutoRoutingSavings?.netEstimatedSavingsUsd,
          ),
        }
      : undefined;

  const autoRoutingHeadlineCards: TelemetryHeadlineCard[] =
    autoRoutingSavings?.netEstimatedSavingsUsd != null
      ? [
          {
            key: 'autoRoutingSavingsUsd',
            label: 'Model routing savings (est.)',
            value: autoRoutingSavings.netEstimatedSavingsUsd,
            previousValue: autoRoutingSavings.previousNetEstimatedSavingsUsd,
            unit: 'currency',
          },
        ]
      : [];

  const candidateHeadline: TelemetryHeadlineCard[] = [
    {
      key: 'totalCostUsd',
      label: 'Observed usage',
      value: currentTotals.totalCostUsd,
      previousValue: priorTotals.totalCostUsd,
      unit: 'currency',
    },
    ...billedHeadlineCards,
    ...autoRoutingHeadlineCards,
    {
      key: 'totalTokens',
      label: 'Total tokens',
      value: currentTotals.inputTokens + currentTotals.outputTokens,
      previousValue: priorTotals.inputTokens + priorTotals.outputTokens,
      unit: 'tokens',
    },
    {
      key: 'turns',
      label: 'Agent turns',
      value: currentTotals.turnCount,
      previousValue: priorTotals.turnCount,
      unit: 'count',
    },
    ...subscriptionHeadlineCards,
    {
      key: 'worktrees',
      label: 'Worktrees',
      value: worktreeCount,
      previousValue: priorWorktreeCount,
      unit: 'count',
    },
    {
      key: 'plans',
      label: 'Plans',
      value: planCount,
      previousValue: priorPlanCount,
      unit: 'count',
    },
    {
      key: 'pullRequests',
      label: 'Pull requests',
      value: pullRequestCount,
      previousValue: priorPullRequestCount,
      unit: 'count',
    },
  ];
  const headline = selectHeadlineCards(candidateHeadline);

  return {
    scope: params.scope,
    teamId: teamExternalId,
    range: {
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      granularity: params.granularity,
    },
    filterUserId: filterUserExternalId,
    headline,
    tokensByProvider: tokensByProvider.map(tokenBucketToDto),
    tokensByModel: tokensByModel.map(tokenBucketToDto),
    costByProvider: costByProvider.map(costBucketToDto),
    costByModel: costByModel.map(costBucketToDto),
    toolCategoryTotals: toolCategoryTotals.map((total) => ({
      toolCategory: total.toolCategory,
      total: total.total,
    })),
    eventTypeStatusCounts,
    byUser,
    impactByUser,
    pipelines: pipelines.map((row) => ({
      clientPipelineId: row.clientPipelineId,
      pipelineName: row.pipelineName,
      runCount: row.runCount,
      turnCount: row.turnCount,
      agentTimeMs: row.agentTimeMs,
      totalCostUsd: row.totalCostUsd,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
    })),
    mostExpensiveRuns: mostExpensiveRuns.map((run) => ({
      sessionId: `${run.worktreeExternalId}:${run.sessionKey}`,
      turnCount: run.turnCount,
      label: run.label,
      provider: run.provider,
      model: run.model,
      totalCostUsd: run.totalCostUsd,
      startedAtIso: run.startedAt.toISOString(),
      worktreeId: run.worktreeExternalId,
      branchName: run.branchName,
      prUrl: run.prUrl,
      authorName: run.authorName,
      status: run.status,
      eventType: run.eventType,
      durationMs: run.durationMs,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
    })),
    ...(autoRoutingSavings ? { autoRoutingSavings } : {}),
    ...(billedCost ? { billedCost } : {}),
  };
}
