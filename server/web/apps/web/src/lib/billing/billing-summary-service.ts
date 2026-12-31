import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

import {
  type BillingCapability,
  type BillingPresentation,
  type ModelLibraryAccess,
} from '@canopy/protocol';
import type { OrgTeamsLapseReason } from '@canopy/protocol/settings/organization';

import { prisma } from '@/lib/prisma';
import { type ConcurrencyGate, UNBOUNDED_GATE } from '@/lib/concurrency';

import {
  type EntitlementSource,
  resolveUserEntitlements,
} from './entitlements';
import { getBalance } from './ledger-service';
import {
  LEGACY_ENTITLEMENT_SOURCE,
  LEGACY_FREE_ACCESS,
  LEGACY_LAPSE,
  LEGACY_PLAN,
  LEGACY_TRIAL,
  legacyAllCapabilities,
} from './legacy-wire-constants';
import { requireMembership } from '../teams/team-service';

export type BillingModel = 'FLAT' | 'PER_SEAT';

export type BillingLiveStatus = 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED';

export interface BillingSummaryPlan {
  key: string;
  displayName: string;
  billingModel: BillingModel;
}

export interface BillingSummaryPaymentMethod {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export interface BillingSummary {
  plan: BillingSummaryPlan | null;
  status: BillingLiveStatus | null;
  trial: { active: boolean; endsAt: string } | null;
  nextBillingDate: string | null;
  nextBillingAmountUsd: number | null;
  upgradeChargeUsd?: number | null;
  seatCount: number | null;
  paymentMethod: BillingSummaryPaymentMethod | null;
  walletBalanceUsd: number;
  capabilities: BillingCapability[];
  trialEndedAt: string | null;
  lapseReason: OrgTeamsLapseReason | null;
  coverageNotes: string[];
  pendingCancellation: PendingCancellationSummary | null;
  complimentary: boolean;
}

export interface PendingCancellationSummary {
  effectiveAt: string;
  requestedAt: string | null;
}

interface CardColumns {
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
}

const CARD_SELECT = {
  cardBrand: true,
  cardLast4: true,
  cardExpMonth: true,
  cardExpYear: true,
} as const;

function buildPaymentMethod(
  account: CardColumns | null,
): BillingSummaryPaymentMethod | null {
  if (!account) {
    return null;
  }
  const { cardBrand, cardLast4, cardExpMonth, cardExpYear } = account;
  if (
    cardBrand === null ||
    cardLast4 === null ||
    cardExpMonth === null ||
    cardExpYear === null
  ) {
    return null;
  }
  return {
    brand: cardBrand,
    last4: cardLast4,
    expMonth: cardExpMonth,
    expYear: cardExpYear,
  };
}

function retiredTierFields(): Omit<
  BillingSummary,
  'paymentMethod' | 'walletBalanceUsd' | 'capabilities'
> {
  return {
    plan: LEGACY_PLAN,
    status: null,
    trial: LEGACY_TRIAL,
    nextBillingDate: null,
    nextBillingAmountUsd: null,
    upgradeChargeUsd: null,
    seatCount: null,
    trialEndedAt: null,
    lapseReason: LEGACY_LAPSE,
    coverageNotes: [],
    pendingCancellation: null,
    complimentary: false,
  };
}

function emptySummary(): BillingSummary {
  return {
    ...retiredTierFields(),
    paymentMethod: null,
    walletBalanceUsd: 0,
    capabilities: [],
  };
}

export async function getUserBillingSummary(user: {
  id: number;
  externalId: string;
}): Promise<BillingSummary> {
  const owner = await prisma.user.findUnique({
    where: { externalId: user.externalId },
    select: { billingAccount: { select: CARD_SELECT } },
  });
  if (!owner) {
    return emptySummary();
  }
  const balance = await getBalance({ userId: user.id });
  return {
    ...retiredTierFields(),
    paymentMethod: buildPaymentMethod(owner.billingAccount),
    walletBalanceUsd: balance.balanceUsd,
    capabilities: legacyAllCapabilities(),
  };
}

export interface BillingChromeSummary {
  modelLibrary?: ModelLibraryAccess;
  planKey: string | null;
  planDisplayName: string | null;
  trial: { active: boolean; endsAt: string } | null;
  hasPaymentMethod: boolean;
  source: EntitlementSource;
  displayPlan: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  billingPresentation: BillingPresentation | null;
  pendingCancellation: PendingCancellationSummary | null;
  freeAccess: boolean;
}

export async function getUserBillingChromeSummary(
  user: {
    externalId: string;
  },
  gate: ConcurrencyGate = UNBOUNDED_GATE,
  options: {
    readonly includeBillingPresentation?: boolean;
    readonly optionalModelLibrary?: boolean;
  } = {},
): Promise<BillingChromeSummary> {
  const [entitlements, owner] = await Promise.all([
    gate.run(() =>
      options.optionalModelLibrary
        ? resolveUserEntitlements(user.externalId, {
            optionalModelLibrary: true,
          })
        : resolveUserEntitlements(user.externalId),
    ),
    gate.run(() =>
      prisma.user.findUnique({
        where: { externalId: user.externalId },
        select: { billingAccount: { select: CARD_SELECT } },
      }),
    ),
  ]);

  return {
    planKey: null,
    planDisplayName: null,
    trial: LEGACY_TRIAL,
    hasPaymentMethod:
      buildPaymentMethod(owner?.billingAccount ?? null) !== null,
    source: LEGACY_ENTITLEMENT_SOURCE,
    displayPlan: null,
    billingPresentation: null,
    pendingCancellation: null,
    freeAccess: LEGACY_FREE_ACCESS,
    modelLibrary: entitlements.modelLibrary,
  };
}

export async function getOrgBillingSummary(
  actor: { id: number },
  orgExternalId: string,
): Promise<BillingSummary> {
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);

  const org = await prisma.organization.findUnique({
    where: { externalId: orgExternalId },
    select: { billingAccount: { select: CARD_SELECT } },
  });
  if (!org) {
    return emptySummary();
  }
  const balance = await getBalance({ organizationId: membership.orgId });
  return {
    ...retiredTierFields(),
    paymentMethod: buildPaymentMethod(org.billingAccount),
    walletBalanceUsd: balance.balanceUsd,
    capabilities: legacyAllCapabilities(),
  };
}
