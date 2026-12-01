import {
  getAgentWorkByUser,
  getCoworkDeliveryEntriesByUser,
  getCoworkSharedRunCountByUser,
  getImplementedPlanCountByUser,
  getMergedPullRequestRowsForImpact,
  getOpenedPullRequestRowsForLeaderboard,
  getPipelineStatsByUser,
  getPlanCountByUser,
  getUsageByUser,
  getWorktreeCountByUser,
  type TelemetryRollupFilter,
  type TelemetryRollupScope,
} from './telemetry-rollup';
import type { LeaderboardInput } from './impact-score';
import { UNBOUNDED_GATE, type ConcurrencyGate } from '@/lib/concurrency';
import {
  resolveOrgProfileOverridesByExternalId,
  type EffectiveProfile,
} from '@/lib/teams/profile-overrides';

/** Apply organization profile-name overrides without mutating rollup rows. */
function applyLeaderboardNameOverrides<
  T extends { userExternalId: string | null; userName: string | null },
>(rows: T[], overrides: Map<string, EffectiveProfile>): T[] {
  if (overrides.size === 0) return rows;
  return rows.map((row) => {
    if (row.userExternalId === null) return row;
    const override = overrides.get(row.userExternalId);
    return override ? { ...row, userName: override.name } : row;
  });
}

/**
 * Load the canonical Impact-leaderboard telemetry inputs, including profile
 * name overrides. Digest generation and Statistics share this exact assembly
 * without routing telemetry assembly through the team-service/billing graph.
 */
export async function loadLeaderboardInput(
  scope: TelemetryRollupScope,
  start: Date,
  end: Date,
  filter?: TelemetryRollupFilter,
  gate: ConcurrencyGate = UNBOUNDED_GATE,
): Promise<LeaderboardInput> {
  const [
    openedPrRows,
    mergedPrRows,
    usageRows,
    worktreeCounts,
    planCounts,
    implementedPlanCounts,
    pipelineStats,
    agentWork,
    deliveryEntries,
    coworkSharedRunCounts,
  ] = await Promise.all([
    gate.run(() =>
      getOpenedPullRequestRowsForLeaderboard(scope, start, end, filter),
    ),
    gate.run(() =>
      getMergedPullRequestRowsForImpact(scope, start, end, filter),
    ),
    gate.run(() => getUsageByUser(scope, start, end, filter)),
    gate.run(() => getWorktreeCountByUser(scope, start, end, filter)),
    gate.run(() => getPlanCountByUser(scope, start, end, filter)),
    gate.run(() => getImplementedPlanCountByUser(scope, start, end, filter)),
    gate.run(() => getPipelineStatsByUser(scope, start, end, filter)),
    gate.run(() => getAgentWorkByUser(scope, start, end, filter)),
    gate.run(() => getCoworkDeliveryEntriesByUser(scope, start, end, filter)),
    gate.run(() => getCoworkSharedRunCountByUser(scope, start, end, filter)),
  ]);
  const organizationId =
    scope.kind === 'team-members'
      ? scope.ownerOrganizationId
      : scope.kind === 'owner' && scope.ownerType === 'ORGANIZATION'
        ? (scope.ownerOrganizationId ?? null)
        : null;
  const externalIds = [
    ...openedPrRows,
    ...mergedPrRows,
    ...usageRows,
    ...worktreeCounts,
    ...planCounts,
    ...implementedPlanCounts,
    ...pipelineStats,
    ...agentWork,
    ...deliveryEntries,
    ...coworkSharedRunCounts,
  ]
    .map((row) => row.userExternalId)
    .filter((id): id is string => id !== null);
  const overrides =
    organizationId === null
      ? new Map<string, EffectiveProfile>()
      : await gate.run(() =>
          resolveOrgProfileOverridesByExternalId(organizationId, externalIds),
        );
  return {
    openedPrRows: applyLeaderboardNameOverrides(openedPrRows, overrides),
    mergedPrRows: applyLeaderboardNameOverrides(mergedPrRows, overrides),
    usageRows: applyLeaderboardNameOverrides(usageRows, overrides),
    worktreeCounts: applyLeaderboardNameOverrides(worktreeCounts, overrides),
    planCounts: applyLeaderboardNameOverrides(planCounts, overrides),
    implementedPlanCounts: applyLeaderboardNameOverrides(
      implementedPlanCounts,
      overrides,
    ),
    pipelineStats: applyLeaderboardNameOverrides(pipelineStats, overrides),
    agentWork: applyLeaderboardNameOverrides(agentWork, overrides),
    deliveryEntries: applyLeaderboardNameOverrides(deliveryEntries, overrides),
    coworkSharedRunCounts: applyLeaderboardNameOverrides(
      coworkSharedRunCounts,
      overrides,
    ),
  };
}
