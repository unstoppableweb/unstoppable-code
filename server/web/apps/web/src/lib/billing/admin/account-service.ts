// ---------------------------------------------------------------------------
// Billing admin — account service (CAN-1029 / T14).
//
// Account read model + per-account override writes. `lookupAccount` composes the
// resolver, the account row, its historical subscriptions (read-only; nothing
// writes them since subscription tiers were removed), and the live wallet
// balance (via `getBalance`) into one admin view. `setAccountOverrides` upserts
// the per-account credit price override, creating the billing account row on
// demand for an owner that does not have one yet. No raw SQL.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../../generated/client';
import { getBalance } from '../ledger-service';
import type { LedgerBalance } from '../ledger-types';
import { BillingAdminServiceError } from './errors';
import { assertCreditSalePrice } from '../credit-price';
import { resolveBillingOwner, type ResolvedOwner } from './account-resolver';

const logger = loggerFor('billing-admin-accounts');

// Read-only view of historical `billing_subscriptions` rows (moved here from the
// retired admin subscription service).
export type AdminSubscriptionStatus =
  | 'TRIALING'
  | 'ACTIVE'
  | 'PAST_DUE'
  | 'CANCELED';

export type AdminBillingInterval = 'MONTH' | 'YEAR';

export interface AdminSubscriptionView {
  externalId: string;
  productKey: string;
  status: AdminSubscriptionStatus;
  interval: AdminBillingInterval;
  quantity: number | null;
  unitPriceUsd: number | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  billingStoppedAt: string | null;
  canceledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawSubscriptionRow {
  externalId: string;
  productKey: string;
  status: string;
  interval: string;
  quantity: number | null;
  unitPriceUsd: Prisma.Decimal | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  billingStoppedAt?: Date | null;
  canceledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const SUBSCRIPTION_SELECT = {
  externalId: true,
  productKey: true,
  status: true,
  interval: true,
  quantity: true,
  unitPriceUsd: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  billingStoppedAt: true,
  canceledAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.BillingSubscriptionSelect;

function toStatus(value: string): AdminSubscriptionStatus {
  switch (value) {
    case 'TRIALING':
    case 'ACTIVE':
    case 'PAST_DUE':
    case 'CANCELED':
      return value;
    default:
      return 'CANCELED';
  }
}

function toSubscriptionView(row: RawSubscriptionRow): AdminSubscriptionView {
  return {
    externalId: row.externalId,
    productKey: row.productKey,
    status: toStatus(row.status),
    interval: row.interval === 'YEAR' ? 'YEAR' : 'MONTH',
    quantity: row.quantity,
    unitPriceUsd:
      row.unitPriceUsd === null ? null : row.unitPriceUsd.toNumber(),
    currentPeriodStart: row.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    billingStoppedAt: row.billingStoppedAt?.toISOString() ?? null,
    canceledAt: row.canceledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** LIVE subscription statuses (mirrors the partial-unique index predicate). */
const LIVE_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

export interface AdminCardSummary {
  brand: string | null;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
}

export interface AdminAccountDetails {
  externalId: string;
  stripeCustomerId: string | null;
  defaultPaymentMethodId: string | null;
  card: AdminCardSummary | null;
  creditPriceOverrideUsd: number | null;
  unitPriceOverrideUsd: number | null;
  creditAllotmentOverrideCredits: number | null;
}

export interface AdminAccountView {
  ownerType: 'user' | 'organization';
  ownerExternalId: string;
  email: string | null;
  trialEndsAt: string | null;
  currentPlanKey: string | null;
  account: AdminAccountDetails | null;
  subscriptions: AdminSubscriptionView[];
  wallet: LedgerBalance;
}

export interface SetAccountOverridesInput {
  creditPriceOverrideUsd?: number | null;
}

function toAccountDetails(
  account: ResolvedOwner['account'],
): AdminAccountDetails | null {
  if (!account) {
    return null;
  }
  return {
    externalId: account.externalId,
    stripeCustomerId: account.stripeCustomerId,
    defaultPaymentMethodId: account.defaultPaymentMethodId,
    card: account.cardLast4
      ? {
          brand: account.cardBrand,
          last4: account.cardLast4,
          expMonth: account.cardExpMonth,
          expYear: account.cardExpYear,
        }
      : null,
    creditPriceOverrideUsd:
      account.creditPriceOverrideUsd == null
        ? null
        : account.creditPriceOverrideUsd.toNumber(),
    unitPriceOverrideUsd:
      account.unitPriceOverrideUsd === null
        ? null
        : account.unitPriceOverrideUsd.toNumber(),
    creditAllotmentOverrideCredits:
      account.creditAllotmentOverrideCredits === null
        ? null
        : account.creditAllotmentOverrideCredits.toNumber(),
  };
}

/** Derive the current plan key from the live subscription's `plan:<key>` product. */
function deriveCurrentPlanKey(
  subscriptions: AdminSubscriptionView[],
): string | null {
  const live = subscriptions.find((subscription) =>
    (LIVE_STATUSES as readonly string[]).includes(subscription.status),
  );
  if (!live) {
    return null;
  }
  return live.productKey.startsWith('plan:')
    ? live.productKey.slice('plan:'.length)
    : live.productKey;
}

async function buildAccountView(
  owner: ResolvedOwner,
): Promise<AdminAccountView> {
  const [subscriptionRows, wallet] = await Promise.all([
    owner.account
      ? prisma.billingSubscription.findMany({
          where: { billingAccountId: owner.account.id },
          orderBy: { createdAt: 'desc' },
          select: SUBSCRIPTION_SELECT,
        })
      : Promise.resolve([]),
    getBalance(owner.owner),
  ]);
  const subscriptions = subscriptionRows.map(toSubscriptionView);
  return {
    ownerType: owner.ownerType,
    ownerExternalId: owner.externalId,
    email: owner.email,
    trialEndsAt: owner.trialEndsAt?.toISOString() ?? null,
    currentPlanKey: deriveCurrentPlanKey(subscriptions),
    account: toAccountDetails(owner.account),
    subscriptions,
    wallet,
  };
}

export async function lookupAccount(query: string): Promise<AdminAccountView> {
  const owner = await resolveBillingOwner(query);
  return buildAccountView(owner);
}

export async function setAccountOverrides(
  externalId: string,
  input: SetAccountOverridesInput,
  adminId: number,
): Promise<AdminAccountView> {
  if (input.creditPriceOverrideUsd === undefined) {
    throw new BillingAdminServiceError(
      400,
      'At least one override field is required',
    );
  }

  if (input.creditPriceOverrideUsd !== null)
    assertCreditSalePrice(input.creditPriceOverrideUsd);
  const updateData: Prisma.BillingAccountUpdateInput = {
    creditPriceOverrideUsd: input.creditPriceOverrideUsd,
  };
  const overrideScalars = {
    creditPriceOverrideUsd: input.creditPriceOverrideUsd,
  };

  const owner = await resolveBillingOwner(externalId);
  const ledgerOwner = owner.owner;

  if ('userId' in ledgerOwner) {
    await prisma.billingAccount.upsert({
      where: { userId: ledgerOwner.userId },
      create: { userId: ledgerOwner.userId, ...overrideScalars },
      update: updateData,
      select: { id: true },
    });
  } else {
    await prisma.billingAccount.upsert({
      where: { organizationId: ledgerOwner.organizationId },
      create: {
        organizationId: ledgerOwner.organizationId,
        ...overrideScalars,
      },
      update: updateData,
      select: { id: true },
    });
  }

  logger.info('Admin set account overrides', {
    ownerExternalId: owner.externalId,
    adminId,
  });

  // Re-resolve so the returned view reflects the freshly-written account row.
  return lookupAccount(externalId);
}
