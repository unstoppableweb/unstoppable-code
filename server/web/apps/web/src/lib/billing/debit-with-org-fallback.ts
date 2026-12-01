import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

import { debitAndMaybeAutoTopUp } from './debit-with-auto-top-up';
import { getBalance, type DebitOptions } from './ledger-service';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('debit-with-org-fallback');

export interface DebitWithOrgFallbackOptions extends Omit<
  DebitOptions,
  'owner'
> {
  owner: { userId: number };
  /** The verified work-owner organization whose pool may receive the spill. */
  fundingOrganizationId: number | null;
  /**
   * Record the funding decision durably before spending, and replay that
   * decision on every later attempt instead of re-deriving it.
   *
   * Required by sweep/outbox callers whose `usageRequestId` is deliberately
   * re-issued after a crash, or while an earlier attempt is still in flight.
   * Without it the same usage can be charged twice — see `resolveFundingPlan`.
   */
  replayable?: boolean;
}

export interface DebitWithOrgFallbackResult {
  /** True only when every emitted ledger debit was an idempotent replay. */
  idempotent: boolean;
  /**
   * Credits this call actually moved, summed over the debits that were NOT
   * idempotent replays.
   *
   * `idempotent` alone cannot answer "how much was charged just now" for a
   * split. A `:user` + `:org:<id>` plan where one leg replayed and the other was
   * new returns `idempotent: false`, so a caller that accumulates its own
   * `amountCredits` on that signal adds the FULL amount a second time — the
   * replayed leg included. Callers that persist a running total (digests stamp
   * `billed_credits` per attempt) must add this instead.
   */
  newlyChargedCredits: Prisma.Decimal;
}

/**
 * Distinguishes this module's own refusals from transient infrastructure
 * failures at the call sites, which are sweeps: `settleAccount` aborts the whole
 * account on a throw, so alerting needs to tell "this row can never settle as
 * written" apart from "the database blipped, retry later". Every `code` here is
 * a permanent condition for a given row — retrying the same input cannot
 * succeed — so they should page a human rather than feed a retry loop.
 */
export class DebitWithOrgFallbackError extends Error {
  readonly code:
    | 'missing-fallback-organization'
    | 'usage-request-id-too-long'
    | 'funding-plan-mismatch';

  constructor(
    code:
      | 'missing-fallback-organization'
      | 'usage-request-id-too-long'
      | 'funding-plan-mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'DebitWithOrgFallbackError';
    this.code = code;
  }
}

/**
 * A split debit that committed one leg and then failed on a later one.
 *
 * Distinct from `DebitWithOrgFallbackError`, whose codes are all permanent
 * refusals: this one means money genuinely moved and the operation is
 * incomplete. `creditsAlreadyCharged` is what committed before the failure, so
 * a caller persisting a running total can record it instead of losing it and
 * later double-counting or under-counting on replay.
 */
export class DebitWithOrgFallbackPartialError extends Error {
  /** Credits committed by legs that succeeded before the failure. */
  readonly creditsAlreadyCharged: Prisma.Decimal;
  /** The leg that failed, for correlating with the ledger. */
  readonly failedUsageRequestId: string;
  readonly cause: unknown;

  constructor(
    creditsAlreadyCharged: Prisma.Decimal,
    failedUsageRequestId: string,
    cause: unknown,
  ) {
    super(
      `Split debit failed on ${failedUsageRequestId} after committing ${creditsAlreadyCharged.toString()} credits: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = 'DebitWithOrgFallbackPartialError';
    this.creditsAlreadyCharged = creditsAlreadyCharged;
    this.failedUsageRequestId = failedUsageRequestId;
    this.cause = cause;
  }
}

/** One ledger debit the plan calls for, in emission order. */
interface PlannedDebit {
  owner: { userId: number } | { organizationId: number };
  actorUserId?: number;
  amountCredits: Prisma.Decimal | number | string;
  usageRequestId: string;
  metadata: Record<string, unknown> | undefined;
}

/** The decision: how one usage is split, and onto which pool. */
interface FundingPlan {
  userCredits: Prisma.Decimal;
  orgCredits: Prisma.Decimal;
  organizationId: number | null;
}

/**
 * `usage_request_id` is `VARCHAR(64)` and Postgres *errors* rather than
 * truncating, so an over-long composed key is a permanent `value too long` 500
 * from deep inside the ledger write. The split suffixes (`:user`,
 * `:org:<id>`) are appended by this module, so this module is where the budget
 * has to be checked — `ledger-service.expireCredits` already does the same for
 * its caller-supplied `idempotencyKey`.
 */
const MAX_USAGE_REQUEST_ID_LENGTH = 64;

/**
 * Decimal scale of `amount_credits` and of this module's own plan columns.
 *
 * The caller's amount is NOT already at this scale: `creditsFromUsd` divides by
 * the $0.15 catalog rate without rounding, so most real costs are
 * non-terminating (`0.017 / 0.15 = 0.11333333333333333333`). Postgres rounds on
 * insert, so a plan persisted from an unquantized value comes back at a
 * DIFFERENT value than the one in memory — and every replay would then compare
 * `0.113333` against `0.11333333333333333333`, fail the plan-integrity check,
 * and permanently stall that usage's caller. Quantizing up front, exactly as
 * `ledger-service.parseCreditAmount` does for the debits themselves, makes the
 * database round-trip lossless and keeps the integrity check meaning what it
 * says: this row is corrupt, not merely re-read.
 */
const LEDGER_CREDIT_SCALE = 6;

/**
 * Structural P2002 detection, matching `ledger-service.isUniqueConstraintError`
 * and the repo's other race-recovery paths. Deliberately not
 * `instanceof Prisma.PrismaClientKnownRequestError`: that class is not a runtime
 * value on the generated client here, so the `instanceof` throws
 * "Right-hand side of 'instanceof' is not an object" and turns a recoverable
 * insert race into a hard failure.
 */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function assertUsageRequestKeyFits(key: string): string {
  if (key.length > MAX_USAGE_REQUEST_ID_LENGTH) {
    throw new DebitWithOrgFallbackError(
      'usage-request-id-too-long',
      `usageRequestId ${key} is ${key.length} characters; the ledger column holds at most ${MAX_USAGE_REQUEST_ID_LENGTH}`,
    );
  }
  return key;
}

/**
 * Reject an over-long key BEFORE any money moves.
 *
 * Checking each composed key lazily at its own debit call site is not enough:
 * `:user` is shorter than `:org:<id>`, so a base near the limit lets the
 * personal debit COMMIT and then throws on the org key — a partial charge whose
 * remainder can never be written, and whose every replay re-derives the same
 * over-long key and throws again.
 *
 * Budgeted against the DECIDED plan, not against today's scoped organization.
 * different unrecoverable refusals follow from getting that wrong: budgeting
 * every membership rejects a split that fits because some never-used org has a
 * longer id, and budgeting the current organization rejects a usage whose durable answer
 * needs no org key at all (a legacy bare-key replay, or a plan with no spill)
 * merely because a long-id pool became eligible in the meantime.
 */
function assertPlanKeysFit(usageRequestId: string, plan: FundingPlan): void {
  if (plan.orgCredits.lte(0) || plan.organizationId === null) {
    return;
  }
  if (plan.userCredits.gt(0)) {
    assertUsageRequestKeyFits(`${usageRequestId}:user`);
  }
  assertUsageRequestKeyFits(`${usageRequestId}:org:${plan.organizationId}`);
}

/** Personal wallet first, remainder onto the captured owner pool. */
function splitAgainstBalance(
  totalCredits: Prisma.Decimal,
  userBalance: Prisma.Decimal,
  organizationId: number | undefined,
): FundingPlan {
  if (organizationId === undefined) {
    return {
      userCredits: totalCredits,
      orgCredits: new Prisma.Decimal(0),
      organizationId: null,
    };
  }
  const userCredits = userBalance.gt(0)
    ? Prisma.Decimal.min(totalCredits, userBalance)
    : new Prisma.Decimal(0);
  const orgCredits = totalCredits.minus(userCredits);
  return {
    userCredits,
    orgCredits,
    organizationId: orgCredits.gt(0) ? organizationId : null,
  };
}

/**
 * Decide — once, durably — how a replayable usage is funded.
 *
 * ## The race this closes
 *
 * A replayable `usageRequestId` can be settled by two workers at the same time
 * (stream-triggered `syncChatUsage` overlapping the periodic sweep; two sandbox
 * settlement passes). `ledger-service.executeWrite` already runs each individual
 * debit in a Serializable transaction under a `FOR UPDATE` lock on the OWNER
 * row, so no single debit races itself — but a split spans two owners, so two
 * attempts take two different row locks and neither blocks.
 *
 * If each attempt re-derives the split from the live wallet balance, and that
 * balance moves in between (an unrelated debit, an auto-top-up, an allotment
 * grant), the attempts disagree:
 *
 *   A: no rows yet, balance 2 → plans `user 2` + `org 3`
 *   B: no rows yet, balance 0 → plans `org 5`
 *   B writes `org 5`; A writes `user 2`, then its `org 3` is deduped against
 *   B's existing 5-credit row — `executeWrite` returns the existing row and
 *   ignores the new amount — so a 5-credit usage has charged 7.
 *
 * Serializing the *decision* is necessary but NOT sufficient, which is what two
 * earlier revisions of this module got wrong: the decision also has to survive
 * until both of its debits are written. Two serialized planners still disagree
 * if the balance moves between their turns, and a lock released before the
 * debits does not prevent that.
 *
 * ## The mechanism
 *
 * The plan is therefore persisted before any money moves, and every later
 * attempt replays it verbatim rather than re-deciding. The `usage_request_id`
 * UNIQUE constraint is the whole concurrency mechanism: both attempts try to
 * insert, exactly one wins, and the loser adopts the winner's row. No advisory
 * lock and no interactive transaction, so nothing holds a pooled connection
 * while the work it guards asks for more of them.
 *
 * Because the plan row is written BEFORE any debit, "a plan exists" is the
 * durable marker that this usage's funding was already settled — which is also
 * what lets the lookup be one indexed read instead of a scan over the ledger's
 * whole key family.
 *
 * ## Two consequences worth stating plainly
 *
 * **A frozen plan can overdraft the personal wallet.** `userCredits` is fixed
 * against the balance at plan time, so if the wallet drains before the debit
 * lands, the replay charges the wallet negative rather than re-routing that
 * portion to the pool. That is the deliberate trade: `ledger-service.debit`
 * permits the overdraft, settlement happens after delivery anyway, and a plan
 * that re-decides is the double-charge bug this exists to prevent. It is still
 * a surprising outcome to see in support — "wallet went negative while an
 * eligible pool sat idle" — so it is written down rather than inferred.
 *
 * **A rolling deploy is a genuine race window.** A replica running the previous
 * version settles the same usage under the BARE key while this version may
 * settle it as `:user` + `:org:<id>`; those keys do not collide, so the usage
 * could be charged by both. The bare-key lookup below narrows the window but
 * cannot close it — an old writer can always commit after the check. This is a
 * deployment-ordering problem, not one a recheck can fix. Its blast radius is
 * bounded: only users with an eligible org pool, only for usages settled during
 * a single rollout. Tracked in CAN-2433.
 */
async function resolveFundingPlan(
  options: DebitWithOrgFallbackOptions,
  totalCredits: Prisma.Decimal,
): Promise<FundingPlan> {
  const { owner, fundingOrganizationId, usageRequestId } = options;

  const existing = await prisma.aiCreditSplitFundingPlan.findUnique({
    where: { usageRequestId },
    select: { userCredits: true, orgCredits: true, organizationId: true },
  });
  if (existing) {
    if (
      existing.organizationId !== null &&
      existing.organizationId !== fundingOrganizationId
    ) {
      logger.warn('funding_plan_scope_mismatch', {
        usageRequestId,
        capturedFundingOrganizationId: fundingOrganizationId,
        plannedFundingOrganizationId: existing.organizationId,
      });
    }
    return existing;
  }

  // A usage settled under the BARE key before this module gained a fallback has
  // no plan row, and both replayable callers wrote bare keys until then. Without
  // this check such a usage would be re-planned as a split the moment a pool
  // became eligible and charged a second time on top of the row it already has.
  // One `@unique` lookup, not a scan: the bare key is the whole question.
  const legacyBareDebit = await prisma.aiCreditLedgerEntry.findUnique({
    where: { usageRequestId },
    select: { id: true },
  });
  if (legacyBareDebit) {
    // Deliberately not persisted as a plan: that ledger row is already the
    // durable marker, and re-emitting the bare debit below is an idempotent
    // replay that keeps the usage on the wallet it was originally charged to.
    return {
      userCredits: totalCredits,
      orgCredits: new Prisma.Decimal(0),
      organizationId: null,
    };
  }

  const organizationId = fundingOrganizationId ?? undefined;
  // Only a split needs the balance; the bare-key path lets the ledger's own
  // overdraft guard decide, exactly as it did before the org fallback existed.
  const userBalance =
    organizationId === undefined
      ? new Prisma.Decimal(0)
      : new Prisma.Decimal((await getBalance(owner)).balanceCredits);
  const planned = splitAgainstBalance(
    totalCredits,
    userBalance,
    organizationId,
  );

  // Before persisting: a plan whose keys cannot fit could never settle, and the
  // row would be a permanent marker for a usage that always refuses.
  assertPlanKeysFit(usageRequestId, planned);

  try {
    await prisma.aiCreditSplitFundingPlan.create({
      data: {
        usageRequestId,
        userCredits: planned.userCredits,
        orgCredits: planned.orgCredits,
        organizationId: planned.organizationId,
      },
    });
    return planned;
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }
    // A concurrent attempt won the insert. ITS decision is authoritative —
    // adopting it is precisely what stops the two attempts from writing
    // complementary halves that do not sum to the total.
    const winner = await prisma.aiCreditSplitFundingPlan.findUnique({
      where: { usageRequestId },
      select: { userCredits: true, orgCredits: true, organizationId: true },
    });
    if (!winner) {
      throw error;
    }
    return winner;
  }
}

/** Expand a decided plan into the ledger debits that realize it. */
function debitsForPlan(
  options: DebitWithOrgFallbackOptions,
  plan: FundingPlan,
  totalCredits: Prisma.Decimal,
): PlannedDebit[] {
  const { owner, usageRequestId, metadata } = options;

  // A plan whose halves do not sum to the total can only come from a corrupted
  // or hand-edited row. Spending against it is exactly the overcharge this
  // module exists to prevent, so refuse rather than partially settle.
  const planTotal = plan.userCredits.plus(plan.orgCredits);
  if (!planTotal.equals(totalCredits)) {
    throw new DebitWithOrgFallbackError(
      'funding-plan-mismatch',
      `Funding plan for ${usageRequestId} sums to ${planTotal.toString()} but the usage is ${totalCredits.toString()}`,
    );
  }

  // No pool involved: the pre-split single-wallet debit. Keeps the bare key and
  // the caller's amount verbatim, so that path's idempotency stays byte-for-byte
  // what it was before the org fallback existed.
  if (plan.orgCredits.lte(0)) {
    return [
      {
        owner,
        amountCredits: options.amountCredits,
        usageRequestId,
        metadata,
      },
    ];
  }

  assertPlanKeysFit(usageRequestId, plan);

  if (plan.organizationId === null) {
    throw new DebitWithOrgFallbackError(
      'missing-fallback-organization',
      `Cannot settle split debit ${usageRequestId}: plan spills ${plan.orgCredits.toString()} credits but names no organization`,
    );
  }
  const organizationId = plan.organizationId;

  const splitMetadata = (split: 'user' | 'org'): Record<string, unknown> => ({
    ...metadata,
    split,
    fallbackOrganizationId: organizationId,
  });

  const debits: PlannedDebit[] = [];
  if (plan.userCredits.gt(0)) {
    debits.push({
      owner,
      amountCredits: plan.userCredits,
      usageRequestId: `${usageRequestId}:user`,
      metadata: splitMetadata('user'),
    });
  }
  debits.push({
    owner: { organizationId },
    actorUserId: options.actorUserId ?? owner.userId,
    amountCredits: plan.orgCredits,
    usageRequestId: `${usageRequestId}:org:${organizationId}`,
    metadata: splitMetadata('org'),
  });
  return debits;
}

/**
 * Debit a user's personal wallet first, then spill any uncovered remainder onto
 * the verified work-owner org pool. The pool may overdraft intentionally because
 * settlement happens after the usage has already been delivered.
 */
export async function debitWithOrgFallback(
  options: DebitWithOrgFallbackOptions,
): Promise<DebitWithOrgFallbackResult> {
  const totalCredits = new Prisma.Decimal(
    options.amountCredits,
  ).toDecimalPlaces(LEDGER_CREDIT_SCALE);

  // A non-positive amount is "nothing to bill", not an error. Both replayable
  // call sites are sweeps that clear their pending row on return, and both can
  // legitimately price a turn at zero; throwing would strand that row and make
  // every later sweep of the account fail on the same item.
  if (totalCredits.lte(0)) {
    return { idempotent: true, newlyChargedCredits: new Prisma.Decimal(0) };
  }

  // The bare key is budgeted up front because it bounds the plan row's own
  // `VarChar(64)` column as well as the ledger's.
  assertUsageRequestKeyFits(options.usageRequestId);
  const primaryPool = options.fundingOrganizationId ?? undefined;

  // The interactive gateway path mints a fresh key per request and is never
  // replayed concurrently, so it pays for none of the durable-plan machinery.
  const plan = options.replayable
    ? await resolveFundingPlan(options, totalCredits)
    : splitAgainstBalance(
        totalCredits,
        primaryPool === undefined
          ? new Prisma.Decimal(0)
          : new Prisma.Decimal(
              (await getBalance(options.owner)).balanceCredits,
            ),
        primaryPool,
      );

  const results: Array<{ idempotent: boolean }> = [];
  let newlyChargedCredits = new Prisma.Decimal(0);
  for (const debit of debitsForPlan(options, plan, totalCredits)) {
    let result: { idempotent: boolean };
    try {
      result = await debitAndMaybeAutoTopUp({
        owner: debit.owner,
        actorUserId: debit.actorUserId,
        amountCredits: debit.amountCredits,
        reason: options.reason,
        usageRequestId: debit.usageRequestId,
        metadata: debit.metadata,
      });
    } catch (error) {
      // Nothing has committed yet, so there is no partial charge to report and
      // no reason to obscure the failure. Rethrowing verbatim keeps every
      // existing caller's error handling — `sandbox-settlement`'s permanent-vs-
      // transient triage, and the propagate-and-halt in `syncChatUsage` — seeing
      // the error it already knows how to classify.
      if (newlyChargedCredits.lte(0)) throw error;

      // A split spans two owners and two transactions, so a later leg can fail
      // after an earlier one COMMITTED. Throwing bare here would discard the
      // amount that already moved, and the caller's `catch` would have no way to
      // recover it — a digest would then be stamped from a later replay that
      // reports only the remaining leg, permanently understating the ledger
      // while looking settled (non-null) to the reconcile query.
      throw new DebitWithOrgFallbackPartialError(
        newlyChargedCredits,
        debit.usageRequestId,
        error,
      );
    }
    results.push(result);
    // Accumulated per leg, so a split whose `:user` leg replayed and whose
    // `:org:<id>` leg was new reports only the org leg as newly charged.
    if (!result.idempotent) {
      newlyChargedCredits = newlyChargedCredits.plus(
        new Prisma.Decimal(debit.amountCredits),
      );
    }
  }
  // `results` is never empty: a positive total always yields a positive
  // `userCredits` or `orgCredits`, so this cannot be the vacuous
  // `[].every() === true` that would report a dropped charge as a replay.
  return {
    idempotent: results.every((result) => result.idempotent),
    newlyChargedCredits,
  };
}
