// ---------------------------------------------------------------------------
// AI credit SALE price (USD per credit).
//
// One price for everyone: the list price below, unless an admin stamped a
// per-account override (`billing_accounts.credit_price_override_usd`, set
// through the admin account overrides). There are no plan tiers, so nothing
// else moves the price. Distinct from the burn valuation of a credit.
//
// The list price used to be read from `billing_plans.free.credit_price_usd`;
// it is now a code constant with the same value.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import { BillingAdminServiceError } from './admin/errors';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { prisma } from '@/lib/prisma';

/** The list price of one AI credit, in USD. */
export const FREE_LIST_CREDIT_PRICE_USD = 0.6;

/**
 * The sale price for a billing account's stored override (`null` when none),
 * falling back to the list price.
 */
export function creditPriceUsdFromOverride(
  override: Prisma.Decimal | number | null | undefined,
): number {
  return override == null ? FREE_LIST_CREDIT_PRICE_USD : Number(override);
}

/**
 * The per-credit sale price to charge an owner at, for the grant and sale path
 * (top-ups, auto top-ups and the webhook grant fallback). The price captured
 * here is stamped on the PaymentIntent at charge time, so a later override
 * change cannot alter an in-flight grant.
 *
 * A personal organization never had an override applied (its entitlements
 * carry no price), so it keeps the list price.
 */
export async function resolveOwnerCreditPriceUsd(
  owner: LedgerOwner,
): Promise<number> {
  if (isUserOwner(owner)) {
    const account = await prisma.billingAccount.findUnique({
      where: { userId: owner.userId },
      select: { creditPriceOverrideUsd: true },
    });
    return creditPriceUsdFromOverride(account?.creditPriceOverrideUsd);
  }
  const org = await prisma.organization.findUnique({
    where: { id: owner.organizationId },
    select: {
      personalOwnerUserId: true,
      billingAccount: { select: { creditPriceOverrideUsd: true } },
    },
  });
  if (!org || org.personalOwnerUserId !== null) {
    return FREE_LIST_CREDIT_PRICE_USD;
  }
  return creditPriceUsdFromOverride(org.billingAccount?.creditPriceOverrideUsd);
}

/** DECIMAL(12,4): reject rounding, zero-price sales, and overflow. */
export function assertCreditSalePrice(value: number): void {
  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    value >= 100000000 ||
    new Prisma.Decimal(String(value)).decimalPlaces() > 4
  ) {
    throw new BillingAdminServiceError(
      400,
      'Credit sale price must be positive, below 100000000, and have at most four decimal places',
    );
  }
}
