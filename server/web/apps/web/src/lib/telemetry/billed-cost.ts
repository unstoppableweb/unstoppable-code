import type {
  SubscriptionPlanUsageRow,
  TelemetryCostBucket,
  TelemetryTimeGranularity,
} from '@canopy/protocol/telemetry';
import type { SubscriptionAccountMonth } from './telemetry-rollup';
import {
  getEffectiveMonthlyPrice,
  labelForPlanKey,
  normalizePlanKey,
  providerForPlanKey,
  type SubscriptionProvider,
} from './subscription-plan-catalog';

export interface BilledCostParams {
  accountMonths: readonly SubscriptionAccountMonth[];
  overrides: ReadonlyMap<string, number>;
  /** Inclusive range start. */
  rangeStart: Date;
  /** Exclusive range end. */
  rangeEnd: Date;
  granularity: TelemetryTimeGranularity;
}

export interface BilledCostBuckets {
  byBucket: TelemetryCostBucket[];
  totalUsd: number;
  /** Distinct accounts whose plan has no catalog default or override. */
  unpricedAccountCount: number;
}

interface Contribution {
  bucketStart: Date;
  provider: string;
  planKey: string;
  usd: number;
}

// --- UTC calendar helpers (DB truncation is UTC in deployment) --------------

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function truncDay(d: Date): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
}

function truncHour(d: Date): Date {
  return new Date(
    Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      d.getUTCHours(),
    ),
  );
}

/** Monday-truncated week, matching Postgres `date_trunc('week', ...)`. */
function truncWeek(d: Date): Date {
  const day = truncDay(d);
  const mondayOffset = (day.getUTCDay() + 6) % 7;
  return new Date(day.getTime() - mondayOffset * MS_PER_DAY);
}

function addMonth(monthStart: Date): Date {
  return new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1),
  );
}

function daysInMonth(monthStart: Date): number {
  return new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 0),
  ).getUTCDate();
}

function bucketStartFor(
  instant: Date,
  granularity: TelemetryTimeGranularity,
): Date {
  if (granularity === 'hour') {
    return truncHour(instant);
  }
  if (granularity === 'week') {
    return truncWeek(instant);
  }
  return truncDay(instant);
}

/**
 * Distribute every priceable account-month into per-bucket contributions.
 *
 * The subscription's effective monthly price is amortized as a flat daily rate
 * (`price / daysInMonth`). For hour granularity each hour carries `dailyRate /
 * 24`; for day/week each intersecting day carries the full `dailyRate` assigned
 * to its (day- or Monday-week-) truncated bucket. Only the portion of the
 * month intersecting `[rangeStart, rangeEnd)` contributes.
 */
function computeContributions(params: BilledCostParams): {
  contributions: Contribution[];
  unpricedAccountKeys: Set<string>;
} {
  const contributions: Contribution[] = [];
  const unpricedAccountKeys = new Set<string>();
  const { rangeStart, rangeEnd, overrides, granularity } = params;

  for (const accountMonth of params.accountMonths) {
    const provider = normalizeProvider(accountMonth.provider);
    if (!provider) {
      continue;
    }
    const planKey = normalizePlanKey(provider, accountMonth.planType);
    const price = getEffectiveMonthlyPrice(planKey, overrides);
    if (price === null) {
      unpricedAccountKeys.add(accountMonth.accountKey);
      continue;
    }

    const monthStart = accountMonth.month;
    const monthEnd = addMonth(monthStart);
    const overlapStart = new Date(
      Math.max(monthStart.getTime(), rangeStart.getTime()),
    );
    const overlapEnd = new Date(
      Math.min(monthEnd.getTime(), rangeEnd.getTime()),
    );
    if (overlapStart.getTime() >= overlapEnd.getTime()) {
      continue;
    }

    const dailyRate = price / daysInMonth(monthStart);

    if (granularity === 'hour') {
      const hourRate = dailyRate / 24;
      for (
        let cursor = truncHour(overlapStart).getTime();
        cursor < overlapEnd.getTime();
        cursor += MS_PER_HOUR
      ) {
        contributions.push({
          bucketStart: new Date(cursor),
          provider,
          planKey,
          usd: hourRate,
        });
      }
    } else {
      for (
        let cursor = truncDay(overlapStart).getTime();
        cursor < overlapEnd.getTime();
        cursor += MS_PER_DAY
      ) {
        contributions.push({
          bucketStart: bucketStartFor(new Date(cursor), granularity),
          provider,
          planKey,
          usd: dailyRate,
        });
      }
    }
  }

  return { contributions, unpricedAccountKeys };
}

function normalizeProvider(provider: string): SubscriptionProvider | null {
  const lowered = provider.toLowerCase();
  return lowered === 'claude' || lowered === 'codex' ? lowered : null;
}

/**
 * Aggregate billed cost into `provider`-keyed time buckets for the cost chart /
 * table, plus a range total and the unpriced-account tally.
 */
export function computeBilledCostBuckets(
  params: BilledCostParams,
): BilledCostBuckets {
  const { contributions, unpricedAccountKeys } = computeContributions(params);

  const byBucketKey = new Map<string, TelemetryCostBucket>();
  let totalUsd = 0;
  for (const contribution of contributions) {
    totalUsd += contribution.usd;
    const bucketStartIso = contribution.bucketStart.toISOString();
    const mapKey = `${bucketStartIso} ${contribution.provider}`;
    const existing = byBucketKey.get(mapKey);
    if (existing) {
      existing.totalCostUsd += contribution.usd;
    } else {
      byBucketKey.set(mapKey, {
        bucketStartIso,
        key: contribution.provider,
        totalCostUsd: contribution.usd,
      });
    }
  }

  const byBucket = [...byBucketKey.values()].sort(
    (a, b) =>
      a.bucketStartIso.localeCompare(b.bucketStartIso) ||
      a.key.localeCompare(b.key),
  );

  return {
    byBucket,
    totalUsd,
    unpricedAccountCount: unpricedAccountKeys.size,
  };
}

/**
 * Summarize billed cost grouped by provider + normalized plan key. Includes
 * unpriced plans (with `effectiveMonthlyUsd: null` and `billedUsd: 0`) so the
 * Subscriptions panel can surface them. No per-account rows are emitted.
 */
export function summarizeSubscriptionsByPlan(
  params: BilledCostParams,
): SubscriptionPlanUsageRow[] {
  const { contributions } = computeContributions(params);

  const billedByPlan = new Map<string, number>();
  for (const contribution of contributions) {
    billedByPlan.set(
      contribution.planKey,
      (billedByPlan.get(contribution.planKey) ?? 0) + contribution.usd,
    );
  }

  interface PlanAggregate {
    provider: SubscriptionProvider;
    accountKeys: Set<string>;
    accountMonths: number;
  }
  const groups = new Map<string, PlanAggregate>();
  for (const accountMonth of params.accountMonths) {
    const provider = normalizeProvider(accountMonth.provider);
    if (!provider) {
      continue;
    }
    const planKey = normalizePlanKey(provider, accountMonth.planType);
    const existing = groups.get(planKey);
    if (existing) {
      existing.accountKeys.add(accountMonth.accountKey);
      existing.accountMonths += 1;
    } else {
      groups.set(planKey, {
        provider,
        accountKeys: new Set([accountMonth.accountKey]),
        accountMonths: 1,
      });
    }
  }

  return [...groups.entries()]
    .map(([planKey, aggregate]) => {
      const provider = providerForPlanKey(planKey) ?? aggregate.provider;
      return {
        provider,
        planKey,
        label: labelForPlanKey(planKey),
        accountCount: aggregate.accountKeys.size,
        effectiveMonthlyUsd: getEffectiveMonthlyPrice(
          planKey,
          params.overrides,
        ),
        monthsActive: aggregate.accountMonths,
        billedUsd: billedByPlan.get(planKey) ?? 0,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}
