import { assertNotPersonalOrganization } from './personal-organization';
import type {
  SubscriptionPlanPricingRow,
  SubscriptionPricingResponse,
} from '@canopy/protocol/telemetry';
import { prisma } from '@/lib/prisma';
import {
  DEFAULT_PLAN_PRICES_USD_PER_MONTH,
  getEffectiveMonthlyPrice,
  labelForPlanKey,
  normalizePlanKey,
  providerForPlanKey,
  type SubscriptionProvider,
} from '@/lib/telemetry/subscription-plan-catalog';
import { TelemetryAgentProvider } from '../../../generated/client';
import {
  canEditUsageStatsConfig,
  canViewUsageStats,
  TeamServiceError,
} from './team-permissions';
import { requireMembership, resolveUsageStatsMinRole } from './team-service';

const MAX_PLAN_KEY_LENGTH = 96;
const MAX_MONTHLY_PRICE_USD = 1_000_000;

/** Map the Prisma provider enum to a catalog subscription provider. */
function toSubscriptionProvider(
  provider: TelemetryAgentProvider,
): SubscriptionProvider | null {
  if (provider === TelemetryAgentProvider.CLAUDE) {
    return 'claude';
  }
  if (provider === TelemetryAgentProvider.CODEX) {
    return 'codex';
  }
  return null;
}

interface PlanAggregate {
  planKey: string;
  provider: SubscriptionProvider;
  accountCount: number;
  rawPlanTypes: Set<string>;
}

/**
 * Resolve the observed, priceable subscription plan types for an org, joined
 * with catalog defaults and per-org overrides. Member-visible per
 * `canViewUsageStats`; the response's `canEdit` reflects whether the caller may
 * change overrides.
 */
export async function getSubscriptionPlanPricing(
  user: { id: number },
  orgId: string,
): Promise<SubscriptionPricingResponse> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  const minRole = await resolveUsageStatsMinRole(membership.orgId);
  if (!canViewUsageStats(membership.role, minRole)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view usage settings',
    );
  }

  const [accounts, overrideRows] = await Promise.all([
    prisma.providerSubscriptionAccount.findMany({
      where: { organizationId: membership.orgId },
      select: { provider: true, accountKey: true, planType: true },
    }),
    prisma.organizationPlanPriceOverride.findMany({
      where: { organizationId: membership.orgId },
      select: { planKey: true, monthlyPriceUsd: true },
    }),
  ]);

  const overrides = new Map<string, number>(
    overrideRows.map((row) => [row.planKey, row.monthlyPriceUsd.toNumber()]),
  );

  const aggregates = new Map<string, PlanAggregate>();
  for (const account of accounts) {
    const provider = toSubscriptionProvider(account.provider);
    if (!provider) {
      continue;
    }
    const planKey = normalizePlanKey(provider, account.planType);
    const existing = aggregates.get(planKey);
    if (existing) {
      existing.accountCount += 1;
      if (account.planType) {
        existing.rawPlanTypes.add(account.planType);
      }
    } else {
      aggregates.set(planKey, {
        planKey,
        provider,
        accountCount: 1,
        rawPlanTypes: new Set(account.planType ? [account.planType] : []),
      });
    }
  }

  const plans: SubscriptionPlanPricingRow[] = [...aggregates.values()]
    .map((aggregate) => {
      const defaultMonthlyUsd =
        DEFAULT_PLAN_PRICES_USD_PER_MONTH[aggregate.planKey] ?? null;
      const overrideMonthlyUsd = overrides.get(aggregate.planKey) ?? null;
      return {
        planKey: aggregate.planKey,
        provider: aggregate.provider,
        label: labelForPlanKey(aggregate.planKey),
        rawPlanTypes: [...aggregate.rawPlanTypes].sort(),
        accountCount: aggregate.accountCount,
        defaultMonthlyUsd,
        overrideMonthlyUsd,
        effectiveMonthlyUsd: getEffectiveMonthlyPrice(
          aggregate.planKey,
          overrides,
        ),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));

  return { plans, canEdit: canEditUsageStatsConfig(membership.role) };
}

/**
 * Create, update, or (when `monthlyPriceUsd` is null) delete a per-org plan
 * price override. Gated on `canEditUsageStatsConfig`.
 */
export async function setSubscriptionPlanPriceOverride(
  user: { id: number },
  orgId: string,
  input: { planKey: string; monthlyPriceUsd: number | null },
): Promise<void> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canEditUsageStatsConfig(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to edit usage settings',
    );
  }

  const planKey = input.planKey.trim();
  if (
    planKey.length === 0 ||
    planKey.length > MAX_PLAN_KEY_LENGTH ||
    providerForPlanKey(planKey) === null
  ) {
    throw new TeamServiceError(400, 'Invalid plan key');
  }

  if (input.monthlyPriceUsd === null) {
    await prisma.organizationPlanPriceOverride.deleteMany({
      where: { organizationId: membership.orgId, planKey },
    });
    return;
  }

  const price = input.monthlyPriceUsd;
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price < 0 ||
    price > MAX_MONTHLY_PRICE_USD
  ) {
    throw new TeamServiceError(400, 'Invalid monthly price');
  }

  await prisma.organizationPlanPriceOverride.upsert({
    where: {
      organizationId_planKey: { organizationId: membership.orgId, planKey },
    },
    create: {
      organizationId: membership.orgId,
      planKey,
      monthlyPriceUsd: price,
    },
    update: { monthlyPriceUsd: price },
  });
}
