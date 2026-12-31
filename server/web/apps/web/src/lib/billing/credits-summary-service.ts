import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

import type {
  AiCreditsOrgPoolFunding,
  AiCreditsSource,
} from '@canopy/protocol';
import type { CreditsUsagePeriodKind } from '@canopy/protocol/settings/billing';

import { legacyCreditLink } from '@/hosted/registry';
import { prisma } from '@/lib/prisma';
import {
  resolveScopedOrgPool,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';

import {
  getAutoTopUpSettings,
  getMonthlyAutoTopUpSpendUsd,
  type AutoTopUpSettings,
} from './auto-top-up-service';
import { resolveOwnerCreditPriceUsd } from './credit-price';
import { getBalance } from './ledger-service';
import {
  ownerWhere,
  type ConsumptionSplit,
  type LedgerOwner,
} from './ledger-types';
import { requireMembership } from '../teams/team-service';
import { canEditOrg, TeamServiceError } from '../teams/team-permissions';

const USAGE_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CreditsSummary {
  balanceCredits: number;
  balanceUsd: number;
  creditPriceUsd: number;
  split: ConsumptionSplit;
  allotmentTotalCredits: number;
  dailyDripCapCredits: number;
  dailyDrip: {
    enabled: boolean;
    capCredits: number;
  };
  nextRefillAt: string | null;
  nextAllotmentAt: string | null;
  autoTopUp: AutoTopUpSettings;
  monthlySpentUsd: number;
  usedThisCycleCredits: number;
  usagePeriodStart: string;
  usagePeriodEnd: string | null;
  usagePeriodKind: CreditsUsagePeriodKind;
  monthlyResetAt: string;
  activeSource: AiCreditsSource;
  udLinked: boolean;
  orgPool?: AiCreditsOrgPoolFunding | null;
  seatCount?: number;
  perSeatAllotmentCredits?: number;
}

function startOfNextMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

interface UsageWindow {
  start: Date;
  end: Date;
}

function usageWindowEndingAt(now: Date): UsageWindow {
  return {
    start: new Date(now.getTime() - USAGE_WINDOW_DAYS * DAY_MS),
    end: new Date(now.getTime()),
  };
}

async function usedCreditsInWindow(
  owner: LedgerOwner,
  window: UsageWindow,
): Promise<number> {
  const agg = await prisma.aiCreditLedgerEntry.aggregate({
    _sum: { amountCredits: true },
    where: {
      ...ownerWhere(owner),
      transactionType: 'USAGE',
      createdAt: { gte: window.start, lte: window.end },
    },
  });
  const sum = agg._sum.amountCredits;
  if (sum === null) {
    return 0;
  }
  const used = -sum.toNumber();
  return used > 0 ? used : 0;
}

function usageFields(
  window: UsageWindow,
  usedThisCycleCredits: number,
): Pick<
  CreditsSummary,
  | 'usedThisCycleCredits'
  | 'usagePeriodStart'
  | 'usagePeriodEnd'
  | 'usagePeriodKind'
> {
  return {
    usedThisCycleCredits,
    usagePeriodStart: window.start.toISOString(),
    usagePeriodEnd: window.end.toISOString(),
    usagePeriodKind: 'rolling-30-days',
  };
}

const RETIRED_GRANT_FIELDS = {
  allotmentTotalCredits: 0,
  dailyDripCapCredits: 0,
  dailyDrip: { enabled: false, capCredits: 0 },
  nextRefillAt: null,
  nextAllotmentAt: null,
} as const;

export async function getUserCreditsSummary(
  user: { id: number; externalId: string },
  opts?: {
    now?: Date;
    organization?: FundingOrganization;
  },
): Promise<CreditsSummary> {
  const now = opts?.now ?? new Date();
  const owner: LedgerOwner = { userId: user.id };
  const usageWindow = usageWindowEndingAt(now);

  const [
    balance,
    autoTopUp,
    monthlySpentUsd,
    usedThisCycleCredits,
    creditPriceUsd,
    linkedEmail,
  ] = await Promise.all([
    getBalance(owner),
    getAutoTopUpSettings(owner),
    getMonthlyAutoTopUpSpendUsd(owner, { now }),
    usedCreditsInWindow(owner, usageWindow),
    resolveOwnerCreditPriceUsd(owner),
    legacyCreditLink.linkedEmail(user.id),
  ]);

  const udLinked = linkedEmail !== null;
  const scopedPool = await resolveScopedOrgPool(opts?.organization ?? null);
  const orgPool =
    scopedPool.status === 'eligible' && opts?.organization
      ? await prisma.organization.findUnique({
          where: { id: opts.organization.id },
          select: { externalId: true, name: true },
        })
      : null;

  return {
    balanceCredits: balance.balanceCredits,
    balanceUsd: balance.balanceUsd,
    creditPriceUsd,
    split: balance.split,
    ...RETIRED_GRANT_FIELDS,
    autoTopUp,
    monthlySpentUsd,
    ...usageFields(usageWindow, usedThisCycleCredits),
    monthlyResetAt: startOfNextMonthUtc(now).toISOString(),
    activeSource: udLinked ? 'unstoppable' : 'canopy',
    udLinked,
    orgPool: orgPool
      ? { orgId: orgPool.externalId, orgName: orgPool.name }
      : null,
  };
}

export async function getOrgCreditsSummary(
  actor: { id: number },
  orgExternalId: string,
  opts?: { now?: Date },
): Promise<CreditsSummary> {
  const now = opts?.now ?? new Date();
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view credits for this organization',
    );
  }
  const owner: LedgerOwner = { organizationId: membership.orgId };
  const usageWindow = usageWindowEndingAt(now);

  const [
    balance,
    autoTopUp,
    monthlySpentUsd,
    usedThisCycleCredits,
    creditPriceUsd,
    org,
  ] = await Promise.all([
    getBalance(owner),
    getAutoTopUpSettings(owner),
    getMonthlyAutoTopUpSpendUsd(owner, { now }),
    usedCreditsInWindow(owner, usageWindow),
    resolveOwnerCreditPriceUsd(owner),
    prisma.organization.findUnique({
      where: { id: membership.orgId },
      select: { _count: { select: { users: true } } },
    }),
  ]);

  return {
    balanceCredits: balance.balanceCredits,
    balanceUsd: balance.balanceUsd,
    creditPriceUsd,
    split: balance.split,
    ...RETIRED_GRANT_FIELDS,
    autoTopUp,
    monthlySpentUsd,
    ...usageFields(usageWindow, usedThisCycleCredits),
    monthlyResetAt: startOfNextMonthUtc(now).toISOString(),
    activeSource: 'canopy',
    udLinked: false,
    seatCount: org?._count.users ?? 0,
    perSeatAllotmentCredits: 0,
  };
}
