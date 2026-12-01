// ---------------------------------------------------------------------------
// AI credit ledger — pure types + owner/FIFO helpers (CAN-1025 / T10).
//
// This module is intentionally free of database access. It defines the public
// result shapes and the small set of pure helpers the service composes:
//   - owner discriminator + where/lock projections
//   - `computeConsumptionSplit`, the FIFO bucketing primitive used both to
//     record what a USAGE debit consumed and to report a balance's remaining
//     spendable split.
//
// The only Prisma dependency here is `Prisma.Decimal` (exact decimal math) and
// the `AiCreditTransactionType` enum type. All decimal math is exact — see the
// module comment in `ledger-service.ts` for the deliberate no-float rationale.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import type { AiCreditTransactionType } from '../../../generated/client';

/** A ledger owner is exactly one of a user or an organization. */
export type LedgerOwner = { userId: number } | { organizationId: number };

/**
 * Spendable credits bucketed by origin. Values are `Prisma.Decimal` strings
 * (`"0"` when a bucket is empty, otherwise 6-dp exact, matching the
 * `Decimal(12,6)` column). Used two ways with the same shape:
 *   - on a USAGE row's metadata: how much this debit consumed per bucket;
 *   - on a balance read: the remaining spendable amount per bucket.
 */
export interface ConsumptionSplit {
  dripCredits: string; // remaining DAILY_DRIP-origin credits (historical daily-drip grants)
  allotmentCredits: string; // GRANT / REFUND origins
  purchasedCredits: string; // PURCHASE / AUTO_TOP_UP origins
}

export interface LedgerBalance {
  balanceCredits: number; // Number only at the boundary
  balanceUsd: number;
  split: ConsumptionSplit; // remaining spendable, bucketed
  // Next on-demand grant boundary surfaced by `getBalance` (T11).
  // `nextAllotmentAt` is the live subscription's cycle end, and `null` when
  // there is no live subscription, a non-user wallet, or the rare case where
  // the allotment grant write itself failed and was skipped.
  nextAllotmentAt: Date | null; // current subscription cycle end (next allotment)
}

export interface LedgerEntryResult {
  externalId: string;
  transactionType: AiCreditTransactionType;
  amountCredits: number;
  balanceAfterCredits: number;
  reason: string;
  createdAt: Date;
  idempotent: boolean; // true when a prior row was returned unchanged
}

/** The single positive ledger row shape the FIFO primitive needs. */
export interface FifoLedgerRow {
  id: number; // used to record the post-walk frontier cursor
  amountCredits: Prisma.Decimal;
  transactionType: AiCreditTransactionType;
}

/**
 * FIFO consumption cursor after a walk. `entryId` is the id of the oldest
 * positive row still carrying unspent balance (null = every positive row was
 * consumed / overdrafted); `consumed` is how much of that frontier row is
 * already spent. Persisted so the next debit scans only the live tail.
 */
export interface FrontierPosition {
  entryId: number | null;
  consumed: Prisma.Decimal;
}

/** Result of walking FIFO positive rows against a magnitude to consume. */
export interface ConsumptionResult {
  consumed: ConsumptionSplit;
  remaining: ConsumptionSplit;
  overdraftCredits: string; // magnitude beyond available positives; "0" if none
  frontier: FrontierPosition; // oldest still-unspent positive row after the walk
}

/** Owner-column projection for a ledger `where` / create `data`. */
export interface OwnerWhere {
  userId: number | null;
  organizationId: number | null;
}

/** Owner-row lock target for `SELECT id FROM <table> ... FOR UPDATE`. */
export interface OwnerLock {
  table: 'users' | 'organizations';
  id: number;
}

export function isUserOwner(owner: LedgerOwner): owner is { userId: number } {
  return 'userId' in owner;
}

/** Sets exactly one owner column, forcing the other to `null`. */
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

/** Exact sum of a set of positive (spendable) rows; empty → `Decimal(0)`. */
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
      // GRANT / REFUND / (and any other positive origin) → allotment.
      //
      // The NEGATIVE types (USAGE, EXPIRATION, GRANT_EXPIRATION,
      // REFUND_CLAWBACK) are consumption, not origins, and deliberately have no
      // bucket: every caller feeds this only `positiveRows` (`loadPositiveRows`
      // filters `amountCredits > 0`), so a negative row can never reach this
      // switch and be mis-bucketed as an `allotment` origin. Keep that filter in
      // place when adding a new negative type.
      return 'allotment';
  }
}

/**
 * Format an exact non-negative Decimal for a consumption bucket string. Empty
 * buckets render as the canonical `"0"`; non-zero buckets render at the 6-dp
 * scale of the `Decimal(12,6)` column (e.g. `"0.750000"`).
 */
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

/**
 * Walk FIFO positive rows, consuming `amount` from the earliest rows first.
 * Reporting-only — never mutates prior rows. Returns:
 *   - `consumed`: how much of `amount` came from each origin bucket;
 *   - `remaining`: the positives left in each bucket after that consumption;
 *   - `overdraftCredits`: any remainder of `amount` beyond available positives.
 *
 * `amount` is a non-negative magnitude; a zero/negative `amount` consumes
 * nothing (`remaining` mirrors the positives left after `alreadyConsumed`,
 * `overdraft` is `"0"`).
 *
 * `alreadyConsumed` (default `0`) is FIFO-depleted from the earliest rows
 * BEFORE `amount` is attributed, and is charged to neither `consumed` nor
 * `remaining`. This is what lets a single `debit()` attribute only its own
 * magnitude on top of what earlier debits already drew down: the ledger is
 * append-only, so `positiveRows` always carry their full original amounts, and
 * `alreadyConsumed` = (total positives − pre-debit balance) is the amount prior
 * debits consumed. When called with a maintained frontier cursor, `positiveRows`
 * is only the live tail and `alreadyConsumed` is the frontier row's spent prefix,
 * so the walk stays bounded; called with the full history it is exact either way.
 *
 * `frontier` in the result is the oldest row still carrying unspent balance after
 * this walk (with its spent prefix), so callers can persist it and skip the
 * consumed head next time.
 */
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

    // Deplete the already-consumed prefix first — charged to neither bucket.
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

    // The first row left with unspent balance is the new FIFO frontier; its
    // spent prefix is whatever the skip + this walk drew from it.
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
