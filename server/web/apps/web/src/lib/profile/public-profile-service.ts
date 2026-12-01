// ---------------------------------------------------------------------------
// Public read service for the opt-in `/profile/<username>` surface.
//
// Resolves a claimed username to an enabled + ACTIVE profile (fail-closed null
// otherwise — unknown and unpublished must be indistinguishable), then assembles
// the serializable `PublicProfileResponse` from cross-org, user-global telemetry
// rollups. Never surfaces provider account keys/emails, org ids/names, or
// per-plan usage rows — only aggregate numbers cross the wire.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import {
  computeBilledCostBuckets,
  summarizeSubscriptionsByPlan,
} from '@/lib/telemetry/billed-cost';
import {
  getActiveSubscriptionAccountMonths,
  getAgentWorkByUser,
  getCoworkDeliveryEntriesByUser,
  getCoworkSharedRunCountByUser,
  getImplementedPlanCountByUser,
  getMergedPullRequestRowsForImpact,
  getOpenedPullRequestRowsForLeaderboard,
  getPipelineStatsByUser,
  getPlanCountByUser,
  getTurnCountsByDay,
  getUsageByUser,
  getWorktreeCountByUser,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';
import { computeUserLeaderboard } from '@/lib/telemetry/impact-score';
import { getUserBillingChromeSummary } from '@/lib/billing/billing-summary-service';
import {
  createConcurrencyGate,
  defaultQueryConcurrency,
  type ConcurrencyGate,
  UNBOUNDED_GATE,
} from '@/lib/concurrency';
import {
  validatePublicUsername,
  validateSocialLinks,
  type CanopyPlanTier,
  type MemberProfileLink,
  type ProfileSubscriptionLineup,
  type PublicProfileHeatmapDay,
  type PublicProfileResponse,
  type PublicProfileReusableSharedItem,
  type PublicProfileSharedItem,
} from '@canopy/protocol/profile';
import type {
  TelemetryHeadlineCard,
  TelemetryUserLeaderboardRow,
} from '@canopy/protocol/telemetry';
import {
  listAllPublicSharesForProfile,
  listPublicArtifactsForProfile,
} from './profile-artifact-service';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Week columns in the GitHub-style contribution heatmap (52 past + current). */
const HEATMAP_WEEKS = 53;

interface ResolvedProfile {
  userId: number;
  /** User `externalId` (uuid) — the billing/entitlements lookup key. */
  externalId: string;
  username: string;
  name: string;
  image: string | null;
  bio: string | null;
  links: MemberProfileLink[];
  joinedAt: Date;
  showCost: boolean;
  showHeatmap: boolean;
}

function parseLinks(value: unknown): MemberProfileLink[] {
  const result = validateSocialLinks(value);
  return result.ok
    ? result.links.map((link) => ({ label: link.platform, url: link.url }))
    : [];
}

/**
 * Resolve a claimed username to an enabled, ACTIVE profile. Returns null for
 * every negative path (invalid username, no row, disabled, suspended user) so
 * the page/route can `notFound()` uniformly.
 */
export async function resolvePublicProfile(
  rawUsername: string,
): Promise<ResolvedProfile | null> {
  const validation = validatePublicUsername(rawUsername);
  if (!validation.ok) {
    return null;
  }
  const row = await prisma.publicProfile.findUnique({
    where: { username: validation.username },
    select: {
      userId: true,
      username: true,
      enabled: true,
      bio: true,
      links: true,
      showCost: true,
      showHeatmap: true,
      user: {
        select: {
          externalId: true,
          name: true,
          image: true,
          createdAt: true,
          status: true,
        },
      },
    },
  });
  if (!row || !row.enabled || row.user.status !== 'ACTIVE') {
    return null;
  }
  return {
    userId: row.userId,
    externalId: row.user.externalId,
    username: row.username,
    name: row.user.name,
    image: row.user.image,
    bio: row.bio,
    links: parseLinks(row.links),
    joinedAt: row.user.createdAt,
    showCost: row.showCost,
    showHeatmap: row.showHeatmap,
  };
}

/**
 * Compute a single user-global leaderboard row for `[start, end)`. Returns null
 * when the user has no activity in the window.
 */
async function leaderboardRowForWindow(
  scope: TelemetryRollupScope,
  start: Date,
  end: Date,
  gate: ConcurrencyGate = UNBOUNDED_GATE,
): Promise<TelemetryUserLeaderboardRow | null> {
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
    // Every call here is deliberately filter-less: the `user-global` scope is
    // already a bare `created_by_user_id = X`, and passing a
    // `TelemetryRollupFilter.attributionUserId` on top of it would spread into
    // the same predicate twice.
  ] = await Promise.all([
    gate.run(() => getOpenedPullRequestRowsForLeaderboard(scope, start, end)),
    gate.run(() => getMergedPullRequestRowsForImpact(scope, start, end)),
    gate.run(() => getUsageByUser(scope, start, end)),
    gate.run(() => getWorktreeCountByUser(scope, start, end)),
    gate.run(() => getPlanCountByUser(scope, start, end)),
    gate.run(() => getImplementedPlanCountByUser(scope, start, end)),
    gate.run(() => getPipelineStatsByUser(scope, start, end)),
    gate.run(() => getAgentWorkByUser(scope, start, end)),
    gate.run(() => getCoworkDeliveryEntriesByUser(scope, start, end)),
    gate.run(() => getCoworkSharedRunCountByUser(scope, start, end)),
  ]);
  const rows = computeUserLeaderboard({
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
  });
  return rows[0] ?? null;
}

interface WindowMetrics {
  totalCostUsd: number;
  totalTokens: number;
  turns: number;
  prsMerged: number;
  plans: number;
  plansImplemented: number;
  worktrees: number;
  billedCostUsd: number | null;
  savingsUsd: number | null;
}

function metricsFromRow(
  row: TelemetryUserLeaderboardRow | null,
  billed: { billedCostUsd: number; savingsUsd: number } | null,
): WindowMetrics {
  return {
    totalCostUsd: row?.totalCostUsd ?? 0,
    totalTokens: row ? row.inputTokens + row.outputTokens : 0,
    turns: row?.turnCount ?? 0,
    prsMerged: row?.prsMerged ?? 0,
    plans: row?.plansCreated ?? 0,
    plansImplemented: row?.plansImplemented ?? 0,
    worktrees: row?.worktreesCreated ?? 0,
    billedCostUsd: billed ? billed.billedCostUsd : null,
    savingsUsd: billed ? billed.savingsUsd : null,
  };
}

function buildCards(
  current: WindowMetrics,
  previous: WindowMetrics | null,
  showCost: boolean,
): TelemetryHeadlineCard[] {
  const prev = (pick: (m: WindowMetrics) => number): number | null =>
    previous ? pick(previous) : null;
  const cards: TelemetryHeadlineCard[] = [];

  if (showCost) {
    cards.push({
      key: 'totalCostUsd',
      label: 'AI work orchestrated',
      value: current.totalCostUsd,
      previousValue: prev((m) => m.totalCostUsd),
      unit: 'currency',
    });
    if (current.billedCostUsd !== null) {
      cards.push({
        key: 'billedCostUsd',
        label: 'Subscription cost (est.)',
        value: current.billedCostUsd,
        previousValue: previous?.billedCostUsd ?? null,
        unit: 'currency',
      });
      cards.push({
        key: 'savingsUsd',
        label: 'Savings (est.)',
        value: current.savingsUsd ?? 0,
        previousValue: previous?.savingsUsd ?? null,
        unit: 'currency',
      });
    }
  }

  cards.push(
    {
      key: 'totalTokens',
      label: 'Tokens processed',
      value: current.totalTokens,
      previousValue: prev((m) => m.totalTokens),
      unit: 'tokens',
    },
    {
      key: 'turns',
      label: 'Agent turns',
      value: current.turns,
      previousValue: prev((m) => m.turns),
      unit: 'count',
    },
    {
      key: 'prsMerged',
      label: 'Pull requests merged',
      value: current.prsMerged,
      previousValue: prev((m) => m.prsMerged),
      unit: 'count',
    },
    {
      key: 'plans',
      label: 'Plans created',
      value: current.plans,
      previousValue: prev((m) => m.plans),
      unit: 'count',
    },
    {
      key: 'plansImplemented',
      label: 'Plans implemented',
      value: current.plansImplemented,
      previousValue: prev((m) => m.plansImplemented),
      unit: 'count',
    },
    {
      key: 'worktrees',
      label: 'Worktrees',
      value: current.worktrees,
      previousValue: prev((m) => m.worktrees),
      unit: 'count',
    },
  );
  return cards;
}

function utcStartOfDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

/**
 * Densify sparse daily turn buckets into one entry per day across the full
 * `[startInclusive, endInclusive]` UTC window, 0-filling days with no activity.
 * `startInclusive` is Sunday-aligned by the caller, so the resulting array
 * renders as a complete GitHub-style grid with the most recent day on the right.
 */
function mapHeatmap(
  buckets: { day: Date; count: number }[],
  startInclusive: Date,
  endInclusive: Date,
): PublicProfileHeatmapDay[] {
  const countByDate = new Map<string, number>();
  for (const bucket of buckets) {
    countByDate.set(bucket.day.toISOString().slice(0, 10), bucket.count);
  }
  const days: PublicProfileHeatmapDay[] = [];
  for (
    let time = startInclusive.getTime();
    time <= endInclusive.getTime();
    time += MS_PER_DAY
  ) {
    const date = new Date(time).toISOString().slice(0, 10);
    days.push({ date, count: countByDate.get(date) ?? 0 });
  }
  return days;
}

async function resolveCanopyTier(
  externalId: string,
  gate: ConcurrencyGate = UNBOUNDED_GATE,
): Promise<CanopyPlanTier> {
  try {
    const summary = await getUserBillingChromeSummary({ externalId }, gate);
    const key = summary.displayPlan?.key ?? summary.planKey;
    if (key === 'individual' || key === 'business') {
      return key;
    }
    return 'free';
  } catch {
    return 'free';
  }
}

/**
 * Assemble the full public profile DTO for a claimed username, or null when the
 * profile does not resolve (fail-closed). Lifetime cards carry no trend
 * (`previousValue: null`); recent cards compare the last 30 days against the
 * prior 30 days, and week cards compare the last 7 days against the prior 7
 * days. `showCost === false` strips all three money cards everywhere and nulls
 * the subscription lineup; `showHeatmap === false` nulls the heatmap.
 */
export async function getPublicProfileResponse(
  rawUsername: string,
): Promise<PublicProfileResponse | null> {
  return (await getPublicProfilePageData(rawUsername))?.profile ?? null;
}

/** What the public profile page renders, from one read of the share tables. */
export interface PublicProfilePageData {
  profile: PublicProfileResponse;
  /** Every reusable type the owner shares publicly; `profile` lists two. */
  sharedItems: PublicProfileReusableSharedItem[];
}

/**
 * {@link getPublicProfileResponse} plus the full shared list it is built from,
 * so the profile page does not read the share tables a second time.
 */
export async function getPublicProfilePageData(
  rawUsername: string,
): Promise<PublicProfilePageData | null> {
  const profile = await resolvePublicProfile(rawUsername);
  if (!profile) {
    return null;
  }
  const queryGate = createConcurrencyGate(defaultQueryConcurrency());

  const scope: TelemetryRollupScope = {
    kind: 'user-global',
    createdByUserId: profile.userId,
  };
  const now = new Date();
  const d7 = new Date(now.getTime() - 7 * MS_PER_DAY);
  const d14 = new Date(now.getTime() - 14 * MS_PER_DAY);
  const d30 = new Date(now.getTime() - 30 * MS_PER_DAY);
  const d60 = new Date(now.getTime() - 60 * MS_PER_DAY);
  // Anchor the lifetime window at account creation (minus a day of slack) so the
  // raw-SQL date ranges stay index-tight; ingest rows cannot predate the user.
  const lifetimeStart = new Date(profile.joinedAt.getTime() - MS_PER_DAY);
  // GitHub-style heatmap window: the rightmost column is the current week, so
  // align the start to the Sunday `HEATMAP_WEEKS - 1` weeks before this week's
  // Sunday. The window is then densified (0-filled) so the grid is always a full
  // year with today on the right, not a short left-packed run of active days.
  const heatmapEnd = utcStartOfDay(now);
  const heatmapStart = new Date(
    heatmapEnd.getTime() -
      (heatmapEnd.getUTCDay() + (HEATMAP_WEEKS - 1) * 7) * MS_PER_DAY,
  );

  const [
    lifetimeRow,
    recentRow,
    priorRow,
    weekRow,
    priorWeekRow,
    lifetimeAccountMonths,
    recentAccountMonths,
    priorAccountMonths,
    weekAccountMonths,
    priorWeekAccountMonths,
    heatmapBuckets,
    artifacts,
    sharedItems,
    canopyTier,
  ] = await Promise.all([
    leaderboardRowForWindow(scope, lifetimeStart, now, queryGate),
    leaderboardRowForWindow(scope, d30, now, queryGate),
    leaderboardRowForWindow(scope, d60, d30, queryGate),
    leaderboardRowForWindow(scope, d7, now, queryGate),
    leaderboardRowForWindow(scope, d14, d7, queryGate),
    queryGate.run(() =>
      getActiveSubscriptionAccountMonths(scope, lifetimeStart, now),
    ),
    queryGate.run(() => getActiveSubscriptionAccountMonths(scope, d30, now)),
    queryGate.run(() => getActiveSubscriptionAccountMonths(scope, d60, d30)),
    queryGate.run(() => getActiveSubscriptionAccountMonths(scope, d7, now)),
    queryGate.run(() => getActiveSubscriptionAccountMonths(scope, d14, d7)),
    profile.showHeatmap
      ? queryGate.run(() => getTurnCountsByDay(scope, heatmapStart, now))
      : Promise.resolve(null),
    queryGate.run(() => listPublicArtifactsForProfile(profile.userId)),
    listAllPublicSharesForProfile(profile.userId, queryGate),
    profile.showCost
      ? resolveCanopyTier(profile.externalId, queryGate)
      : Promise.resolve<CanopyPlanTier>('free'),
  ]);

  const showCost = profile.showCost;
  const emptyOverrides = new Map<string, number>();
  function billedFor(
    accountMonths: Awaited<
      ReturnType<typeof getActiveSubscriptionAccountMonths>
    >,
    start: Date,
    end: Date,
    observedCostUsd: number,
  ): { billedCostUsd: number; savingsUsd: number } | null {
    if (!showCost || accountMonths.length === 0) {
      return null;
    }
    const billed = computeBilledCostBuckets({
      accountMonths,
      overrides: emptyOverrides,
      rangeStart: start,
      rangeEnd: end,
      granularity: 'day',
    });
    return {
      billedCostUsd: billed.totalUsd,
      savingsUsd: observedCostUsd - billed.totalUsd,
    };
  }

  const lifetimeMetrics = metricsFromRow(
    lifetimeRow,
    billedFor(
      lifetimeAccountMonths,
      lifetimeStart,
      now,
      lifetimeRow?.totalCostUsd ?? 0,
    ),
  );
  const recentMetrics = metricsFromRow(
    recentRow,
    billedFor(recentAccountMonths, d30, now, recentRow?.totalCostUsd ?? 0),
  );
  const priorMetrics = metricsFromRow(
    priorRow,
    billedFor(priorAccountMonths, d60, d30, priorRow?.totalCostUsd ?? 0),
  );
  const weekMetrics = metricsFromRow(
    weekRow,
    billedFor(weekAccountMonths, d7, now, weekRow?.totalCostUsd ?? 0),
  );
  const priorWeekMetrics = metricsFromRow(
    priorWeekRow,
    billedFor(priorWeekAccountMonths, d14, d7, priorWeekRow?.totalCostUsd ?? 0),
  );

  // Subscription lineup: null when cost is hidden; otherwise the Canopy tier
  // always renders (upsell nudge) and the provider counts come from the same
  // attribution as savings (empty when none). Never expose raw account keys.
  let subscriptionLineup: ProfileSubscriptionLineup | null = null;
  if (profile.showCost) {
    const planRows = summarizeSubscriptionsByPlan({
      accountMonths: lifetimeAccountMonths,
      overrides: emptyOverrides,
      rangeStart: lifetimeStart,
      rangeEnd: now,
      granularity: 'day',
    });
    subscriptionLineup = {
      canopyTier,
      providers: planRows.map((row) => ({
        planLabel: row.label,
        count: row.accountCount,
      })),
    };
  }

  const response: PublicProfileResponse = {
    identity: {
      username: profile.username,
      name: profile.name,
      image: profile.image,
      bio: profile.bio,
      links: profile.links,
      joinedAtIso: profile.joinedAt.toISOString(),
    },
    impactScore: lifetimeRow?.impactScore ?? 0,
    recentImpactScore: recentRow?.impactScore ?? 0,
    weekImpactScore: weekRow?.impactScore ?? 0,
    subscriptionLineup,
    lifetimeCards: buildCards(lifetimeMetrics, null, profile.showCost),
    recentCards: buildCards(recentMetrics, priorMetrics, profile.showCost),
    weekCards: buildCards(weekMetrics, priorWeekMetrics, profile.showCost),
    heatmap: heatmapBuckets
      ? mapHeatmap(heatmapBuckets, heatmapStart, heatmapEnd)
      : null,
    artifacts,
    sharedItems: sharedItems.filter(
      (item): item is PublicProfileSharedItem =>
        item.kind === 'skill' || item.kind === 'pipeline',
    ),
  };
  return { profile: response, sharedItems };
}
