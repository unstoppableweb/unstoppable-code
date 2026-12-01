import { Prisma } from '../../../generated/client';
import { LedgerServiceError } from './ledger-errors';

/** Decimal scale of the credit ledger amount and balance columns. */
export const LEDGER_CREDIT_SCALE = 6;

/** Exact sale-price conversion shared by initiation and settlement. */
export function creditsFromUsdAtPrice(
  usd: Prisma.Decimal | number | string,
  pricePerCredit: Prisma.Decimal | number | string,
): Prisma.Decimal {
  const price = new Prisma.Decimal(pricePerCredit);
  if (!price.isFinite() || price.lte(0)) {
    throw new LedgerServiceError(
      400,
      'pricePerCredit must be a positive number',
    );
  }
  return new Prisma.Decimal(usd).div(price);
}
