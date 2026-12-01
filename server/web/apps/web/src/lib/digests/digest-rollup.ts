import { prisma } from '@/lib/prisma';
import {
  PRIMARY_WORK_EVENT_TYPES,
  buildOwnerScopeFilter,
  getCoworkDeliveryEntriesByUser,
  getMergedPullRequestRowsForImpact,
  getOpenedPullRequestCount,
  getPipelineUsage,
  getPlanCount,
  getPullRequestCountsByState,
  getToolCategoryTotals,
  getTurnCountsByDay,
  getTurnTotals,
  getWorktreeCount,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';
import { computeUserLeaderboard } from '@/lib/telemetry/impact-score';
import { loadLeaderboardInput } from '@/lib/telemetry/leaderboard-input';
import { previousDigestWindow } from './periods';
import type { DigestCadence } from '../../../generated/client';
import { getAdvisoryWorkspaceIds } from '@/lib/telemetry/telemetry-rollup';
import {
  createConcurrencyGate,
  defaultQueryConcurrency,
} from '@/lib/concurrency';

const QUALITATIVE_LIMIT = 60;
const WORKTREE_SUMMARY_LIMIT = 30;

export interface DigestRollupInput {
  subjectType: 'USER' | 'ORGANIZATION';
  subjectId: number;
  periodStart: Date;
  periodEnd: Date;
}

export interface BuildDigestRollupInput extends DigestRollupInput {
  cadence: DigestCadence;
  /**
   * When the rollup is being built, used only to detect an in-progress period.
   *
   * On-demand ranges may end today, so `periodEnd` can sit in the future and
   * the row's data then covers `periodStart` through generation time rather
   * than the full nominal period. Omitted for a closed period, where it would
   * make no difference.
   */
  generatedAt?: Date;
}

export interface DigestRollup {
  primaryWorkTurnCount: number;
  hasPrimaryWork: boolean;
  metrics: {
    turnTotals: Awaited<ReturnType<typeof getTurnTotals>>;
    turnsByDay: Awaited<ReturnType<typeof getTurnCountsByDay>>;
    worktreeCount: number;
    planCount: number;
    openedPullRequestCount: number;
    pullRequestsByState: Awaited<
      ReturnType<typeof getPullRequestCountsByState>
    >;
    mergedPullRequestCount: number;
    mergedPullRequests: Awaited<
      ReturnType<typeof getMergedPullRequestRowsForImpact>
    >;
    coworkDeliveryEntries?: Awaited<
      ReturnType<typeof getCoworkDeliveryEntriesByUser>
    >;
    pipelines: Awaited<ReturnType<typeof getPipelineUsage>>;
    tools: Awaited<ReturnType<typeof getToolCategoryTotals>>;
    contributors: Array<{
      userExternalId: string | null;
      userName: string | null;
      turnCount: number;
      totalCostUsd: number;
      impactScore: number;
    }>;
    previousPeriod: {
      turnCount: number;
      totalCostUsd: number;
      worktreeCount: number;
      planCount: number;
      mergedPullRequestCount: number;
      contributorCount: number;
    } | null;
  };
  qualitative: {
    worktrees: Array<{
      branchName: string;
      status: string | null;
      summary: string | null;
    }>;
    worktreeSummaries: Array<{ summary: string; generatedAt: string }>;
    plans: Array<{
      title: string;
      summary: string | null;
      implemented: boolean;
    }>;
    pullRequests: Array<{
      title: string;
      state: string;
      mergedAt: string | null;
    }>;
    omittedCounts?: {
      worktrees: number;
      worktreeSummaries: number;
      plans: number;
      pullRequests: number;
    };
  };
}

export type DigestSufficiency = 'sufficient' | 'thin' | 'empty';

/** Classify whether the deterministic facts can support a useful narrative. */
export function assessDigestSufficiency(
  rollup: DigestRollup,
  options: { minTurns: number },
): DigestSufficiency {
  if (rollup.primaryWorkTurnCount === 0) return 'empty';
  const hasDurableArtifact =
    rollup.qualitative.worktrees.some((worktree) =>
      Boolean(worktree.summary),
    ) ||
    rollup.qualitative.worktreeSummaries.length > 0 ||
    rollup.qualitative.plans.length > 0 ||
    rollup.qualitative.pullRequests.length > 0 ||
    rollup.metrics.openedPullRequestCount > 0 ||
    rollup.metrics.mergedPullRequestCount > 0 ||
    rollup.metrics.pipelines.length > 0;
  return rollup.primaryWorkTurnCount < options.minTurns || !hasDurableArtifact
    ? 'thin'
    : 'sufficient';
}

/**
 * Telemetry scope for a digest subject.
 *
 * The USER scope is membership-restricted, unlike the public profile's use of
 * `user-global`. Authorship is not access: `created_by_user_id` survives a
 * user leaving an organization, so an unrestricted scope would keep pulling
 * that organization's PR titles, plan summaries, and worktree summaries into
 * the ex-member's personal digest — a report they can then enable anonymous
 * sharing on themselves, with no organization admin in the loop.
 *
 * Restricting to current memberships means a personal digest still covers the
 * work the user actually does at work (which is the point of the feature), but
 * stops covering an organization the moment they lose access to it.
 */
async function scopeFor(
  input: DigestRollupInput,
): Promise<TelemetryRollupScope> {
  if (input.subjectType !== 'USER') {
    return {
      kind: 'owner',
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: input.subjectId,
    };
  }
  // personal-org-memberships: rollup -- A user digest deliberately includes activity across authorized work owners.
  const memberships = await prisma.organizationUser.findMany({
    where: {
      userId: input.subjectId,
      organization: { deletedAt: null },
    },
    select: { organizationId: true },
  });
  const ownerOrganizationIds = memberships.map((row) => row.organizationId);

  // Team ids are derived FROM the live org memberships, not queried in
  // parallel on `userId` alone.
  //
  // An `OrganizationTeamUser` row is not by itself proof of current access.
  // The team-service leave/remove paths delete team memberships in the same
  // transaction as the org membership, but the seat-refund path
  // (`refund-service.ts`) deletes only `organizationUser` — so a refunded seat
  // leaves orphaned team rows behind. Trusting those would let TEAM-owned
  // telemetry from an organization the user has left back into a personal
  // digest they can anonymously share, which is the exact hole this scoping
  // exists to close.
  const teams =
    ownerOrganizationIds.length === 0
      ? []
      : await prisma.organizationTeamUser.findMany({
          where: {
            userId: input.subjectId,
            organizationTeam: {
              organizationId: { in: ownerOrganizationIds },
            },
          },
          select: { organizationTeamId: true },
        });

  return {
    kind: 'user-global',
    createdByUserId: input.subjectId,
    ownerOrganizationIds,
    ownerOrganizationTeamIds: teams.map((row) => row.organizationTeamId),
  };
}

export async function hasPrimaryWorkInPeriod(
  input: DigestRollupInput,
): Promise<boolean> {
  const where = buildOwnerScopeFilter(await scopeFor(input));
  return (
    (await prisma.transcriptTurn.count({
      where: {
        ...where,
        eventType: { in: [...PRIMARY_WORK_EVENT_TYPES] },
        startedAt: { gte: input.periodStart, lt: input.periodEnd },
      },
    })) > 0
  );
}

export async function buildDigestRollup(
  input: BuildDigestRollupInput,
): Promise<DigestRollup> {
  const scope = await scopeFor(input);
  const where = buildOwnerScopeFilter(scope);
  const window = { gte: input.periodStart, lt: input.periodEnd };
  // Advisory chat surfaces are activity, not authored worktrees, so they are
  // excluded from the digest's worktree data for the same reason the
  // leaderboard excludes them.
  const advisoryWorkspaceIds = await getAdvisoryWorkspaceIds(scope);
  const worktreeWhere = {
    ...where,
    ...(advisoryWorkspaceIds.length > 0
      ? { workspaceId: { notIn: advisoryWorkspaceIds } }
      : {}),
    createdAt: window,
  };
  const worktreeSummaryWhere = { worktree: { ...where }, generatedAt: window };
  const planWhere = { ...where, createdAt: window };
  const pullRequestWhere = {
    ...where,
    AND: [{ OR: [{ openedAt: window }, { mergedAt: window }] }],
  };
  // Compare like with like when the period is still in progress.
  //
  // The current-window reads above are all `lt: periodEnd`, so a future end
  // simply means "everything so far" — but `previousDigestWindow` derives the
  // comparison window from `periodEnd - periodStart`, i.e. the NOMINAL length.
  // A today-only digest generated at 10:00Z compared against a full 24-hour
  // previous day makes every `previousPeriod.*` delta below read as a ~60%
  // collapse in activity that is purely an artifact of the clock.
  //
  // The fix is to take the SAME ELAPSED SLICE one nominal period earlier, not
  // simply an equally-long window. Shortening the window in place would move
  // it to `[yesterday 14:00Z, today 00:00Z)` — the previous EVENING measured
  // against this morning. Work is strongly time-of-day dependent, so for a
  // US-centric team that compares an overnight stretch against a full previous
  // workday and reproduces the same phantom collapse from the other direction.
  // Truncating the END of the nominal previous window yields
  // `[yesterday 00:00Z, yesterday 10:00Z)`: the same hours, one period back.
  //
  // Deriving from the untouched nominal `periodEnd` also keeps MONTHLY intact.
  // `previousDigestWindow`'s monthly branch does anchor-day arithmetic on that
  // value (`anchorDayOf(periodEnd)`, then `canonicalEnd === periodEnd`), and a
  // non-midnight stamp would make that equality unsatisfiable and silently
  // degrade canonical-anchor recovery to the persisted start anchor.
  const nominalSpanMs = input.periodEnd.getTime() - input.periodStart.getTime();
  const elapsedMs =
    input.generatedAt !== undefined && input.generatedAt < input.periodEnd
      ? input.generatedAt.getTime() - input.periodStart.getTime()
      : nominalSpanMs;
  const nominalPrevious = previousDigestWindow(
    input.cadence,
    input.periodStart,
    input.periodEnd,
  );
  const previousPeriod =
    elapsedMs < nominalSpanMs
      ? {
          start: nominalPrevious.start,
          end: new Date(nominalPrevious.start.getTime() + elapsedMs),
        }
      : nominalPrevious;
  const previousWindow = {
    gte: previousPeriod.start,
    lt: previousPeriod.end,
  };
  const gate = createConcurrencyGate(defaultQueryConcurrency());
  const [
    primaryWorkCount,
    turnTotals,
    turnsByDay,
    worktreeCount,
    planCount,
    openedPullRequestCount,
    pullRequestsByState,
    userMergedPullRequests,
    userCoworkDeliveryEntries,
    leaderboardInput,
    pipelines,
    tools,
    worktrees,
    worktreeSummaries,
    plans,
    pullRequests,
    totalWorktrees,
    totalWorktreeSummaries,
    totalPlans,
    totalPullRequests,
    mergedPullRequestCount,
    previousTurnTotals,
    previousWorktreeCount,
    previousPlanCount,
    previousMergedPullRequestCount,
    previousLeaderboardInput,
  ] = await Promise.all([
    gate.run(() =>
      prisma.transcriptTurn.count({
        where: {
          ...where,
          eventType: { in: [...PRIMARY_WORK_EVENT_TYPES] },
          startedAt: window,
        },
      }),
    ),
    gate.run(() => getTurnTotals(scope, input.periodStart, input.periodEnd)),
    gate.run(() =>
      getTurnCountsByDay(scope, input.periodStart, input.periodEnd),
    ),
    gate.run(() => getWorktreeCount(scope, input.periodStart, input.periodEnd)),
    gate.run(() => getPlanCount(scope, input.periodStart, input.periodEnd)),
    gate.run(() =>
      getOpenedPullRequestCount(scope, input.periodStart, input.periodEnd),
    ),
    // Windowed: this histogram is serialized into the narrative prompt right
    // under "UTC period: <start> to <end>", so a lifetime count here becomes
    // LLM prose misreporting the period.
    gate.run(() =>
      getPullRequestCountsByState(scope, {
        startInclusive: input.periodStart,
        endExclusive: input.periodEnd,
      }),
    ),
    input.subjectType === 'USER'
      ? gate.run(() =>
          getMergedPullRequestRowsForImpact(
            scope,
            input.periodStart,
            input.periodEnd,
          ),
        )
      : Promise.resolve(null),
    input.subjectType === 'USER'
      ? gate.run(() =>
          getCoworkDeliveryEntriesByUser(
            scope,
            input.periodStart,
            input.periodEnd,
          ),
        )
      : Promise.resolve(null),
    input.subjectType === 'ORGANIZATION'
      ? loadLeaderboardInput(
          scope,
          input.periodStart,
          input.periodEnd,
          undefined,
          gate,
        )
      : Promise.resolve(null),
    gate.run(() => getPipelineUsage(scope, input.periodStart, input.periodEnd)),
    gate.run(() =>
      getToolCategoryTotals(scope, input.periodStart, input.periodEnd),
    ),
    gate.run(() =>
      prisma.worktree.findMany({
        where: worktreeWhere,
        select: { branchName: true, status: true, summary: true },
        orderBy: { createdAt: 'desc' },
        take: QUALITATIVE_LIMIT,
      }),
    ),
    gate.run(() =>
      prisma.worktreeSummary.findMany({
        where: worktreeSummaryWhere,
        select: { summary: true, generatedAt: true },
        orderBy: { generatedAt: 'desc' },
        take: WORKTREE_SUMMARY_LIMIT,
      }),
    ),
    gate.run(() =>
      prisma.plan.findMany({
        where: planWhere,
        select: { title: true, summary: true, implementationStartedAt: true },
        orderBy: { createdAt: 'desc' },
        take: QUALITATIVE_LIMIT,
      }),
    ),
    gate.run(() =>
      prisma.worktreePullRequest.findMany({
        // The window goes under `AND`, not a sibling `OR`. The membership-scoped
        // user filter now returns its own `OR`, and a sibling key would silently
        // replace it — dropping the ownership restriction entirely and pulling in
        // work from organizations the user has left. Two keys, one of them
        // spread, is exactly how that goes unnoticed.
        where: pullRequestWhere,
        select: { title: true, state: true, mergedAt: true },
        orderBy: { updatedAt: 'desc' },
        take: QUALITATIVE_LIMIT,
      }),
    ),
    gate.run(() => prisma.worktree.count({ where: worktreeWhere })),
    gate.run(() =>
      prisma.worktreeSummary.count({ where: worktreeSummaryWhere }),
    ),
    gate.run(() => prisma.plan.count({ where: planWhere })),
    gate.run(() =>
      prisma.worktreePullRequest.count({ where: pullRequestWhere }),
    ),
    gate.run(() =>
      prisma.worktreePullRequest.count({
        where: {
          ...where,
          state: 'MERGED',
          mergedAt: window,
        },
      }),
    ),
    gate.run(() =>
      getTurnTotals(scope, previousPeriod.start, previousPeriod.end),
    ),
    gate.run(() =>
      getWorktreeCount(scope, previousPeriod.start, previousPeriod.end),
    ),
    gate.run(() =>
      getPlanCount(scope, previousPeriod.start, previousPeriod.end),
    ),
    gate.run(() =>
      prisma.worktreePullRequest.count({
        where: {
          ...where,
          state: 'MERGED',
          mergedAt: previousWindow,
        },
      }),
    ),
    input.subjectType === 'ORGANIZATION'
      ? loadLeaderboardInput(
          scope,
          previousPeriod.start,
          previousPeriod.end,
          undefined,
          gate,
        )
      : Promise.resolve(null),
  ]);

  const mergedPullRequests =
    leaderboardInput?.mergedPrRows ?? userMergedPullRequests ?? [];
  const coworkDeliveryEntries =
    leaderboardInput?.deliveryEntries ?? userCoworkDeliveryEntries ?? [];
  const contributors = leaderboardInput
    ? computeUserLeaderboard(leaderboardInput).map((row) => ({
        userExternalId: row.userId,
        userName: row.userName,
        turnCount: row.turnCount,
        totalCostUsd: row.totalCostUsd,
        impactScore: row.impactScore,
      }))
    : [];
  const omittedCount = (total: number, rendered: number) =>
    Math.max(0, total - rendered);

  return {
    primaryWorkTurnCount: primaryWorkCount,
    hasPrimaryWork: primaryWorkCount > 0,
    metrics: {
      turnTotals,
      turnsByDay,
      worktreeCount,
      planCount,
      openedPullRequestCount,
      pullRequestsByState,
      // Exact headline value. `mergedPullRequests` below is deliberately capped
      // at 10,000 because its detailed rows feed leaderboard/narrative work.
      mergedPullRequestCount,
      mergedPullRequests,
      coworkDeliveryEntries,
      // `getPipelineUsage` is a `GROUP BY` with no `LIMIT`, so it returns one
      // row per pipeline the subject touched — and this array is serialized
      // whole into the narrative prompt. Every other qualitative list here is
      // capped at the same limit for the same reason: without it, prompt size
      // and paid token cost scale with the size of the org rather than with
      // the report. Ordering is already "busiest first", so the cap keeps the
      // rows that carry the signal.
      pipelines: pipelines.slice(0, QUALITATIVE_LIMIT),
      tools,
      // NOT sliced: `contributors.length` is the org's headcount in the
      // narrative facts and the email, so truncating it would silently
      // misreport team size. Per-person rows are scrubbed before they reach
      // the prompt (`narrativeFacts`), which is what bounds them there.
      contributors,
      previousPeriod: {
        turnCount: previousTurnTotals.turnCount,
        totalCostUsd: previousTurnTotals.totalCostUsd,
        worktreeCount: previousWorktreeCount,
        planCount: previousPlanCount,
        mergedPullRequestCount: previousMergedPullRequestCount,
        // Match the current Contributors card exactly: the shared Impact
        // leaderboard is the union of usage and delivery signals, so a turn-
        // only distinct-user count would under-report contributors who shipped
        // work without a transcript turn in the period.
        contributorCount: previousLeaderboardInput
          ? computeUserLeaderboard(previousLeaderboardInput).length
          : 0,
      },
    },
    qualitative: {
      worktrees: worktrees.slice(0, QUALITATIVE_LIMIT),
      worktreeSummaries: worktreeSummaries
        .slice(0, WORKTREE_SUMMARY_LIMIT)
        .map((row) => ({
          ...row,
          generatedAt: row.generatedAt.toISOString(),
        })),
      plans: plans.slice(0, QUALITATIVE_LIMIT).map((row) => ({
        title: row.title,
        summary: row.summary,
        implemented: row.implementationStartedAt !== null,
      })),
      pullRequests: pullRequests.slice(0, QUALITATIVE_LIMIT).map((row) => ({
        title: row.title,
        state: row.state,
        mergedAt: row.mergedAt?.toISOString() ?? null,
      })),
      omittedCounts: {
        worktrees: omittedCount(totalWorktrees, worktrees.length),
        worktreeSummaries: omittedCount(
          totalWorktreeSummaries,
          worktreeSummaries.length,
        ),
        plans: omittedCount(totalPlans, plans.length),
        pullRequests: omittedCount(totalPullRequests, pullRequests.length),
      },
    },
  };
}
