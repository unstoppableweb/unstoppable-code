import { Prisma } from '../../../generated/client';
import { BillingAdminServiceError } from './admin/errors';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { prisma } from '@/lib/prisma';

export const FREE_LIST_CREDIT_PRICE_USD = 0.6;

export function creditPriceUsdFromOverride(
  override: Prisma.Decimal | number | null | undefined,
): number {
  return override == null ? FREE_LIST_CREDIT_PRICE_USD : Number(override);
}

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
