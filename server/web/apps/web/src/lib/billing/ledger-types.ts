import { Prisma } from '../../../generated/client';
import type { AiCreditTransactionType } from '../../../generated/client';

export type LedgerOwner = { userId: number } | { organizationId: number };

export interface ConsumptionSplit {
  dripCredits: string;
  allotmentCredits: string;
  purchasedCredits: string;
}

export interface LedgerBalance {
  balanceCredits: number;
  balanceUsd: number;
  split: ConsumptionSplit;
  nextAllotmentAt: Date | null;
}

export interface LedgerEntryResult {
  externalId: string;
  transactionType: AiCreditTransactionType;
  amountCredits: number;
  balanceAfterCredits: number;
  reason: string;
  createdAt: Date;
  idempotent: boolean;
}

export interface FifoLedgerRow {
  id: number;
  amountCredits: Prisma.Decimal;
  transactionType: AiCreditTransactionType;
}

export interface FrontierPosition {
  entryId: number | null;
  consumed: Prisma.Decimal;
}

export interface ConsumptionResult {
  consumed: ConsumptionSplit;
  remaining: ConsumptionSplit;
  overdraftCredits: string;
  frontier: FrontierPosition;
}

export interface OwnerWhere {
  userId: number | null;
  organizationId: number | null;
}

export interface OwnerLock {
  table: 'users' | 'organizations';
  id: number;
}

export function isUserOwner(owner: LedgerOwner): owner is { userId: number } {
  return 'userId' in owner;
}

export function ownerWhere(owner: LedgerOwner): OwnerWhere {
  return isUserOwner(owner)
    ? { userId: owner.userId, organizationId: null }
    : { userId: null, organizationId: owner.organizationId };
}

export function ownerLock(owner: LedgerOwner): OwnerLock {
  return isUserOwner(owner)
    ? { table: 'users', id: owner.userId }
    : { table: 'organizations', id: owner.organizationId };
}

export function totalPositiveCredits(
  positiveRows: readonly FifoLedgerRow[],
): Prisma.Decimal {
  return positiveRows.reduce(
    (acc, row) => acc.plus(row.amountCredits),
    new Prisma.Decimal(0),
  );
}

type ConsumptionBucket = 'drip' | 'allotment' | 'purchased';

function consumptionBucketFor(
  type: AiCreditTransactionType,
): ConsumptionBucket {
  switch (type) {
    case 'DAILY_DRIP':
      return 'drip';
    case 'PURCHASE':
    case 'AUTO_TOP_UP':
      return 'purchased';
    default:
      return 'allotment';
  }
}

function formatBucket(value: Prisma.Decimal): string {
  return value.isZero() ? '0' : value.toFixed(6);
}

interface BucketAccumulator {
  drip: Prisma.Decimal;
  allotment: Prisma.Decimal;
  purchased: Prisma.Decimal;
}

function emptyBuckets(): BucketAccumulator {
  return {
    drip: new Prisma.Decimal(0),
    allotment: new Prisma.Decimal(0),
    purchased: new Prisma.Decimal(0),
  };
}

function toSplit(buckets: BucketAccumulator): ConsumptionSplit {
  return {
    dripCredits: formatBucket(buckets.drip),
    allotmentCredits: formatBucket(buckets.allotment),
    purchasedCredits: formatBucket(buckets.purchased),
  };
}

export function computeConsumptionSplit(
  positiveRows: readonly FifoLedgerRow[],
  amount: Prisma.Decimal,
  alreadyConsumed: Prisma.Decimal = new Prisma.Decimal(0),
): ConsumptionResult {
  const consumed = emptyBuckets();
  const remaining = emptyBuckets();
  const zero = new Prisma.Decimal(0);
  let toSkip = alreadyConsumed.gt(0) ? alreadyConsumed : zero;
  let toConsume = amount.gt(0) ? amount : zero;
  let frontier: FrontierPosition = { entryId: null, consumed: zero };
  let frontierSet = false;

  for (const row of positiveRows) {
    const bucket = consumptionBucketFor(row.transactionType);
    let available = row.amountCredits;

    let skipTaken = zero;
    if (toSkip.gt(0)) {
      skipTaken = toSkip.gte(available) ? available : toSkip;
      available = available.minus(skipTaken);
      toSkip = toSkip.minus(skipTaken);
    }

    const take = toConsume.gt(0)
      ? toConsume.gte(available)
        ? available
        : toConsume
      : zero;
    consumed[bucket] = consumed[bucket].plus(take);
    const rowRemaining = available.minus(take);
    remaining[bucket] = remaining[bucket].plus(rowRemaining);
    toConsume = toConsume.minus(take);

    if (!frontierSet && rowRemaining.gt(0)) {
      frontier = { entryId: row.id, consumed: skipTaken.plus(take) };
      frontierSet = true;
    }
  }

  const overdraft = toConsume.gt(0) ? toConsume : zero;
  return {
    consumed: toSplit(consumed),
    remaining: toSplit(remaining),
    overdraftCredits: formatBucket(overdraft),
    frontier,
  };
}
