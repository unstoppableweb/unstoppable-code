import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
// ---------------------------------------------------------------------------
// Stripe refund / dispute reconciliation (CAN-1033 refund follow-up).
//
// Canopy never INITIATES a reversal — there is no `stripe.refunds.create` and no
// admin endpoint. Support refunds from the Stripe Dashboard and this module
// REACTS, reconciling the charge ledger, the AI credit ledger, subscriptions,
// and org seats onto whatever Stripe says happened.
//
// CONVERGENT AGGREGATES. Stripe does not guarantee event ordering and there is
// no processed-event table, so idempotency here is structural rather than
// journalled:
//   - each reversal is UPSERTED into one `BillingRefund` row keyed on the unique
//     `stripeRefundId` (a `re_...` refund id, or the `dp_...` dispute id for a
//     chargeback — both flavours share one idempotency space);
//   - `BillingCharge.amountRefundedUsd` is RECOMPUTED as the SUM of that
//     charge's SUCCEEDED refund rows, never incremented, so redelivered and
//     out-of-order events land on the same value;
//   - the credit clawback is keyed on the ledger's generic `idempotencyKey`
//     column as `refund:<reversalId>`, so a redelivered `refund.updated` cannot
//     claw the same reversal back twice.
//
// DELIBERATELY NOT HANDLED: `charge.refunded`. It is an aggregate duplicate of
// `refund.created` / `refund.updated`; handling both invites double counting.
// The webhook's default branch logs and returns 200 for it like any other
// unhandled type.
//
// CANCELLATION KNOCK-ONS (no extra work needed, but load-bearing):
//   - entitlements no longer read subscription rows, so flipping one to
//     CANCELED changes no capability; it only keeps the historical row honest;
//   - `settledChargeCovering` already filters `status: 'SUCCEEDED'`, so a
//     REFUNDED charge correctly stops counting as proof the period was paid.
//
// SKIP / THROW CONTRACT (matches `charge-service.ts`): every EXPECTED skip —
// unresolvable charge, missing grant row, absent invite linkage — logs and
// returns so the webhook route still replies 200 and Stripe does not retry.
// Only genuinely unexpected failures (DB errors) throw, so the route 500s and
// Stripe redelivers.
//
// SERVER-ONLY: consumes Stripe API objects and writes via Prisma.
// ---------------------------------------------------------------------------

import type Stripe from 'stripe';
import { hasFullDisputeReinstatement } from './model-library-dispute';
import { getStripeClient } from './stripe';
import { modelLibrary } from '@/hosted/registry';

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { revokeSharedArtifactGrantsOnOrganizationDeparture } from '@/lib/shared-artifacts/departure';

import {
  Prisma,
  type BillingRefundKind,
  type BillingRefundStatus,
} from '../../../generated/client';

import { ownerFromBillingAccount } from './account-service';
import { makeSafeEnqueueBillingEmail } from './billing-email-recipients';
import { publishCreditPoolEvent } from './credit-realtime-publish';
import {
  credit,
  expireCredits,
  getRawBalance,
  survivingCreditsForEntryIds,
} from './ledger-service';
import { isUserOwner, type LedgerOwner } from './ledger-types';

const log = loggerFor('billing/refund-service');

// Best-effort billing-email enqueue (resolve recipients → skip when empty →
// swallow+log). Shared across every billing service — see
// `makeSafeEnqueueBillingEmail`.
const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

const ZERO = new Prisma.Decimal(0);

// --- Refunded seat teardown helpers ----------------------------------------
//
// Moved here from the retired `seat-invite-reservation.ts` (seat charges were
// removed with subscription tiers). Refunds and disputes of historical
// SEAT_PRORATION charges still release the seat they bought.

type SeatInviteReservationDatabase = Pick<
  Prisma.TransactionClient,
  'organizationUser' | 'userInvite'
>;

interface RefundedSeatInviteSnapshot {
  id: number;
  externalId: string;
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'DECLINED';
  organizationId: number | null;
  redeemedByUserId: number | null;
  acceptedByUserId: number | null;
}

type RefundedMembershipDeletion =
  | { kind: 'removed' }
  | { kind: 'missing' }
  | { kind: 'changed' };

/** Delete only the exact membership that was validated for a seat refund. */
async function deleteRefundedMembershipIfUnchanged(
  db: SeatInviteReservationDatabase,
  params: {
    organizationId: number;
    userId: number;
    role: 'OWNER' | 'ADMIN' | 'MEMBER';
    createdAt: Date;
  },
): Promise<RefundedMembershipDeletion> {
  const removed = await db.organizationUser.deleteMany({
    where: {
      organizationId: params.organizationId,
      userId: params.userId,
      role: params.role,
      createdAt: params.createdAt,
    },
  });
  if (removed.count === 1) return { kind: 'removed' };

  const current = await db.organizationUser.findUnique({
    where: {
      organizationId_userId: {
        organizationId: params.organizationId,
        userId: params.userId,
      },
    },
    select: { userId: true },
  });
  return current === null ? { kind: 'missing' } : { kind: 'changed' };
}

type RefundedSeatInviteResolution =
  | { kind: 'revoked' }
  | { kind: 'current'; invite: RefundedSeatInviteSnapshot }
  | { kind: 'missing' };

/**
 * Revoke an ACTIVE refunded-seat invite, or reload the state that beat the CAS.
 *
 * PostgreSQL's UPDATE row lock is load-bearing: when redemption has already
 * updated the invite inside its transaction, this update waits for the member
 * insert to commit and returns zero. The subsequent read can then safely hand
 * the REDEEMED row to membership teardown.
 */
async function revokeOrReloadRefundedSeatInvite(
  db: SeatInviteReservationDatabase,
  invite: RefundedSeatInviteSnapshot,
  now: Date,
): Promise<RefundedSeatInviteResolution> {
  if (invite.status !== 'ACTIVE') {
    return { kind: 'current', invite };
  }

  const revoked = await db.userInvite.updateMany({
    where: { id: invite.id, status: 'ACTIVE' },
    data: { status: 'REVOKED', revokedAt: now },
  });
  if (revoked.count > 0) return { kind: 'revoked' };

  const current = await db.userInvite.findUnique({
    where: { id: invite.id },
    select: {
      id: true,
      externalId: true,
      status: true,
      organizationId: true,
      redeemedByUserId: true,
      acceptedByUserId: true,
    },
  });
  return current === null
    ? { kind: 'missing' }
    : { kind: 'current', invite: current };
}

/** Decimal scale of the ledger's `amount_credits` column. */
const LEDGER_CREDIT_SCALE = 6;

/** `lastChargeError` stamped on a subscription canceled by a refund. */
const REFUND_CANCEL_ERROR = 'refunded';

/** `reason` on the negative clawback ledger row. */
const REFUND_CLAWBACK_REASON = 'refund_clawback';

/** `autoTopUpDisabledReason` stamped when a chargeback lands. */
const CHARGEBACK_DISABLED_REASON = 'chargeback';

/** Grant-metadata `kind` marker on historical org-membership allotment rows. */
const MEMBERSHIP_ALLOTMENT_KIND = 'membership_allotment';

/** Subscription statuses a refund-driven cancel is allowed to act on. */
const LIVE_SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

/** The charge plus its owning account, the shape every reconcile step needs. */
type RefundableCharge = Prisma.BillingChargeGetPayload<{
  include: { billingAccount: true };
}>;

/**
 * A Stripe reversal normalized into the one shape `reconcileReversal` consumes,
 * so a refund and a chargeback follow the identical code path.
 */
interface NormalizedReversal {
  paymentIntentId: string;
  /** `re_...` for a refund; the `dp_...` dispute id for a chargeback. */
  reversalId: string;
  kind: BillingRefundKind;
  status: BillingRefundStatus;
  amountUsd: Prisma.Decimal;
  currency: string;
  reason: string | null;
}

/**
 * What `releaseRefundedSeat` resolved.
 *
 * `needsReviewReason` is RETURNED rather than emailed in place so it flows
 * through the single `isFirstSuccess`-gated notification block in step 6 —
 * otherwise every redelivered SUCCEEDED `refund.updated` re-sends the same
 * support email. `memberUserId` is surfaced so the realtime signal can be
 * published to the wallet that actually moved (the removed member's, not the
 * org's).
 */
interface SeatReleaseOutcome {
  inviteRevoked: boolean;
  memberRemoved: boolean;
  memberUserId: number | null;
  needsReviewReason: string | null;
}

/** What a completed reconcile pass resolved, for the dispute handlers. */
interface ReversalOutcome {
  charge: RefundableCharge;
  owner: LedgerOwner;
  /** True only on the transition INTO `SUCCEEDED` — the email-dedup signal. */
  isFirstSuccess: boolean;
}

/** Minor units → USD, assuming the 2-decimal USD the billing MVP is built on. */
function usdFromMinorUnits(minorUnits: number): Prisma.Decimal {
  return new Prisma.Decimal(minorUnits).dividedBy(100);
}

/**
 * Map a Stripe refund status string onto our enum. Anything not explicitly
 * terminal (`pending`, `requires_action`, `null`) is PENDING and contributes
 * `$0` to the charge aggregate until a later `refund.updated` settles it.
 */
function refundStatusFrom(status: string | null): BillingRefundStatus {
  switch (status) {
    case 'succeeded':
      return 'SUCCEEDED';
    case 'failed':
      return 'FAILED';
    case 'canceled':
      return 'CANCELED';
    default:
      return 'PENDING';
  }
}

/** The PaymentIntent id behind a refund/dispute reference, or null. */
function paymentIntentIdFrom(
  reference: string | Stripe.PaymentIntent | null,
): string | null {
  if (!reference) {
    return null;
  }
  return typeof reference === 'string' ? reference : reference.id;
}

/**
 * Read the fallback `userInviteId` linkage stamped on a SEAT_PRORATION charge.
 * The unique live PaymentIntent association is authoritative when present;
 * metadata covers the synchronous interval before that association is stored.
 */
function readUserInviteId(metadata: Prisma.JsonValue | null): string | null {
  if (metadata === null || typeof metadata !== 'object') {
    return null;
  }
  if (Array.isArray(metadata)) {
    return null;
  }
  const value = metadata.userInviteId;
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** Exact `min(a, b)` without relying on a decimal.js static helper. */
function decimalMin(a: Prisma.Decimal, b: Prisma.Decimal): Prisma.Decimal {
  return a.lessThan(b) ? a : b;
}

/**
 * Recompute `BillingCharge.amountRefundedUsd` as the SUM of the charge's
 * SUCCEEDED reversal rows and reconcile the derived status.
 *
 * Order-independent and idempotent BY CONSTRUCTION: it never increments, so a
 * redelivered or out-of-order event recomputes the same total. `status` flips to
 * REFUNDED only when the sum covers `amountUsd`; a partial refund keeps
 * SUCCEEDED with a non-zero refunded amount. The reverse transition
 * (REFUNDED → SUCCEEDED) is what makes a won dispute self-heal.
 *
 * Both status writes are conditional `updateMany`s so only the legal transition
 * applies — a PENDING or FAILED charge is never dragged into either state.
 */
async function recomputeChargeAggregate(
  charge: RefundableCharge,
  now: Date,
): Promise<Prisma.Decimal> {
  // CONCURRENCY: the aggregate read and the three writes below MUST be one
  // atomic, serialized unit. Stripe does not serialize delivery of distinct
  // events, so two reversals on the same charge can reconcile concurrently.
  // Interleaved, the read-modify-write loses an update: A sums $5, B sums $10,
  // B writes $10 + flips REFUNDED, then A writes $5 and its `else` branch drags
  // the charge back to SUCCEEDED — permanently under-reporting the refund and
  // leaving the charge counting as `settledChargeCovering` proof of payment.
  // Locking the charge row first forces the second reconcile to re-aggregate
  // AFTER the first commits, which is what makes the convergent-aggregate
  // design converge under CONCURRENCY and not merely under retry. Mirrors the
  // `SELECT … FOR UPDATE` shape `ledger-service.ts` `executeWrite` already uses.
  return await prisma.$transaction(
    async (tx) => {
      // Select `refunded_at` under the lock rather than trusting the pre-lock
      // `charge` snapshot: it is the one field preserved across reconciles, so a
      // stale read lets two concurrent reversals each stamp their own `now` and
      // defeat the "first non-zero total wins" invariant below.
      const locked = await tx.$queryRaw<
        { refunded_at: Date | null }[]
      >`SELECT refunded_at FROM billing_charges WHERE id = ${charge.id} FOR UPDATE`;
      const lockedRefundedAt = locked[0]?.refunded_at ?? null;

      const aggregate = await tx.billingRefund.aggregate({
        where: { billingChargeId: charge.id, status: 'SUCCEEDED' },
        _sum: { amountUsd: true },
      });
      const refundedTotal = aggregate._sum.amountUsd ?? ZERO;
      const hasReversal = refundedTotal.greaterThan(0);

      await tx.billingCharge.update({
        where: { id: charge.id },
        data: {
          amountRefundedUsd: refundedTotal,
          // Stamped on the FIRST non-zero total and preserved thereafter; cleared
          // only when the total returns to zero (a won dispute / canceled refund).
          refundedAt: hasReversal ? (lockedRefundedAt ?? now) : null,
        },
      });

      if (refundedTotal.greaterThanOrEqualTo(charge.amountUsd) && hasReversal) {
        await tx.billingCharge.updateMany({
          where: { id: charge.id, status: 'SUCCEEDED' },
          data: { status: 'REFUNDED' },
        });
      } else {
        await tx.billingCharge.updateMany({
          where: { id: charge.id, status: 'REFUNDED' },
          data: { status: 'SUCCEEDED' },
        });
      }

      return refundedTotal;
    },
    // This holds a row lock on the webhook request path, and Prisma's 5s
    // interactive default is tight under exactly the contention this lock exists
    // to create.
    { timeout: 15_000 },
  );
}

/**
 * Claw back the credits a refunded `CREDIT_TOP_UP` granted, CLAMPED to what
 * survived FIFO consumption so the balance is never driven negative.
 *
 * Reuses the cycle-boundary-expiry machinery rather than adding a new ledger op:
 * `expireCredits` already does exactly "retire the surviving portion of specific
 * grant rows, under the owner lock, FIFO-correct, overdraft-rejecting".
 *
 * The targeted magnitude is proportional to the CUMULATIVE refunded total, not
 * to this one reversal, which is what makes two partial refunds converge: the
 * first clawback FIFO-consumes its share, so `survivingCreditsForEntryIds` sees
 * that reduced remainder when the second arrives and the two sum to the full
 * grant instead of double counting.
 *
 * Returns the magnitude actually clawed back, or `null` when there was nothing
 * to claw (no grant row, or every granted credit was already spent).
 */
async function clawBackTopUpCredits(params: {
  owner: LedgerOwner;
  charge: RefundableCharge;
  reversal: NormalizedReversal;
  refundedTotalUsd: Prisma.Decimal;
}): Promise<{ clawedBack: Prisma.Decimal | null; shortfall: boolean }> {
  const { owner, charge, reversal, refundedTotalUsd } = params;

  const grant = await prisma.aiCreditLedgerEntry.findUnique({
    where: { stripePaymentIntentId: charge.stripePaymentIntentId },
    select: { id: true, amountCredits: true },
  });
  if (!grant) {
    log.info('Refund: no credit grant row to claw back', {
      paymentIntentId: charge.stripePaymentIntentId,
      reversalId: reversal.reversalId,
    });
    return { clawedBack: null, shortfall: false };
  }
  if (!charge.amountUsd.greaterThan(0)) {
    log.warn('Refund: cannot proportion clawback for a zero-amount charge', {
      paymentIntentId: charge.stripePaymentIntentId,
      reversalId: reversal.reversalId,
    });
    return { clawedBack: null, shortfall: false };
  }

  // Proportional for a partial refund; the whole grant for a full one. Clamp the
  // ratio at 1 so an over-refund (Stripe permits refunding more than captured in
  // rare currency-adjustment cases) can never target more than was granted.
  const rawRatio = refundedTotalUsd.dividedBy(charge.amountUsd);
  const ratio = rawRatio.greaterThan(1) ? new Prisma.Decimal(1) : rawRatio;

  // `grant × ratio` is the CUMULATIVE target across every reversal on this
  // charge, because `ratio` is derived from the cumulative refunded total.
  const cumulativeTarget = grant.amountCredits
    .times(ratio)
    .toDecimalPlaces(LEDGER_CREDIT_SCALE);

  let shortfall = false;
  // Captured from inside the locked resolver purely so the warning below can
  // report the magnitude that was actually targeted.
  let targetedForLog: Prisma.Decimal = ZERO;
  const result = await expireCredits({
    owner,
    transactionType: 'REFUND_CLAWBACK',
    reason: REFUND_CLAWBACK_REASON,
    idempotencyKey: `refund:${reversal.reversalId}`,
    metadata: {
      kind: 'refund_clawback',
      reversalId: reversal.reversalId,
      aiExpiredOriginalTransactionType: 'PURCHASE',
      stripePaymentIntentId: charge.stripePaymentIntentId,
    },
    // EVERYTHING below runs inside `executeWrite`'s Serializable, owner-locked
    // transaction, and that placement is load-bearing rather than incidental.
    //
    // The target must be NETTED against what earlier reversals already clawed:
    // `surviving` is already net of prior clawbacks (`expireCredits` FIFO-
    // consumes the live tail), so clamping a cumulative target against it double
    // counts — on a $20 / 100-credit top-up, a $5 refund claws 25, then a second
    // $5 refund would target 50 against a surviving 75 and claw 50, removing 75
    // credits for a 50% refund.
    //
    // Reading that sum OUTSIDE the lock does not actually fix it: two reversals
    // reconciling concurrently would both observe the same stale zero and
    // over-claw anyway. Reading it here — and stamping this reversal's own
    // `creditsClawedBackCredits` in the SAME transaction — means the owner row
    // lock serializes the read-modify-write, so the second reversal cannot start
    // until the first's contribution is durably visible.
    //
    // The current reversal is excluded from the sum so a redelivery re-derives
    // the SAME target (and `expireCredits` then no-ops on its
    // `refund:<reversalId>` idempotency key) instead of subtracting its own past
    // effect and clawing a second time.
    resolveMagnitude: async ({ tx, balance }) => {
      const priorClawbacks = await tx.billingRefund.aggregate({
        where: {
          billingChargeId: charge.id,
          status: 'SUCCEEDED',
          stripeRefundId: { not: reversal.reversalId },
        },
        _sum: { creditsClawedBackCredits: true },
      });
      const alreadyClawed =
        priorClawbacks._sum.creditsClawedBackCredits ?? ZERO;
      const netTarget = cumulativeTarget.minus(alreadyClawed);
      const targeted = netTarget.greaterThan(0) ? netTarget : ZERO;

      const surviving = await survivingCreditsForEntryIds(
        tx,
        owner,
        new Set([grant.id]),
        balance,
      );
      if (targeted.greaterThan(surviving)) {
        shortfall = true;
      }
      targetedForLog = targeted;
      const clamped = decimalMin(surviving, targeted);
      const magnitude = clamped.greaterThan(0) ? clamped : ZERO;

      await tx.billingRefund.updateMany({
        where: { stripeRefundId: reversal.reversalId },
        data: { creditsClawedBackCredits: magnitude },
      });
      return magnitude;
    },
  });

  if (shortfall) {
    log.warn('Refund: clawback clamped to surviving credits', {
      paymentIntentId: charge.stripePaymentIntentId,
      reversalId: reversal.reversalId,
      targetedCredits: targetedForLog.toString(),
    });
  }

  // `amountCredits` on an expiry row is negative; report the magnitude. Reading
  // it off the RESULT (rather than the resolver) also covers the idempotent
  // replay path, where the resolver never runs.
  return {
    clawedBack: result ? new Prisma.Decimal(result.amountCredits).abs() : null,
    shortfall,
  };
}

/**
 * Cancel the subscription a refunded historical `SUBSCRIPTION_RENEWAL` paid for.
 *
 * The refunded cycle's allotment credits are deliberately NOT retired any more:
 * subscription tiers were removed and existing allotment balances never expire
 * (the age-based expiry sweep skips allotment grant rows), so stamping them with
 * an expiry would have no effect.
 *
 * The cancel is a conditional `updateMany` over the LIVE statuses, so a
 * redelivered event or an already-canceled row is a no-op (and the caller skips
 * the notification). Cancelling also frees the partial unique index slot
 * (`WHERE status IN (TRIALING, ACTIVE, PAST_DUE)`), so the user can resubscribe.
 */
async function cancelRefundedSubscription(params: {
  owner: LedgerOwner;
  charge: RefundableCharge;
  now: Date;
}): Promise<boolean> {
  const { owner, charge, now } = params;
  if (charge.billingSubscriptionId === null) {
    log.warn('Refund: renewal charge has no linked subscription', {
      paymentIntentId: charge.stripePaymentIntentId,
    });
    return false;
  }

  const subscription = await prisma.billingSubscription.findUnique({
    where: { id: charge.billingSubscriptionId },
    select: { id: true, productKey: true },
  });
  if (!subscription) {
    log.warn('Refund: linked subscription no longer exists', {
      paymentIntentId: charge.stripePaymentIntentId,
      billingSubscriptionId: charge.billingSubscriptionId,
    });
    return false;
  }

  const canceled = await prisma.billingSubscription.updateMany({
    where: {
      id: subscription.id,
      status: { in: [...LIVE_SUBSCRIPTION_STATUSES] },
    },
    data: {
      status: 'CANCELED',
      canceledAt: now,
      nextRenewalRetryAt: null,
      lastChargeError: REFUND_CANCEL_ERROR,
    },
  });
  invalidateModelPolicyForUser();
  if (canceled.count === 0) {
    log.info('Refund: subscription already canceled', {
      billingSubscriptionId: subscription.id,
    });
    return false;
  }

  log.info('Refund: subscription canceled', {
    billingSubscriptionId: subscription.id,
    productKey: subscription.productKey,
    ownerType: isUserOwner(owner) ? 'user' : 'organization',
  });
  return true;
}

/**
 * Claw back ONE removed member's `membership_allotment` credits for a given org
 * + cycle, clamped to what survived — the single-wallet analogue of §2's
 * clawback, used when a refunded seat proration removes a redeemed member.
 */
async function clawBackMemberMembershipAllotment(params: {
  memberUserId: number;
  organizationId: number;
  cycleStart: Date | null;
  reversalId: string;
}): Promise<void> {
  const { memberUserId, organizationId, cycleStart, reversalId } = params;
  if (!cycleStart) {
    return;
  }
  const owner: LedgerOwner = { userId: memberUserId };
  const grantRows = await prisma.aiCreditLedgerEntry.findMany({
    where: {
      userId: memberUserId,
      transactionType: 'GRANT',
      AND: [
        { metadata: { path: ['kind'], equals: MEMBERSHIP_ALLOTMENT_KIND } },
        { metadata: { path: ['organizationId'], equals: organizationId } },
        {
          metadata: {
            path: ['cycleStart'],
            equals: cycleStart.toISOString(),
          },
        },
      ],
    },
    select: { id: true, amountCredits: true },
  });
  if (grantRows.length === 0) {
    return;
  }
  const grantIds = new Set(grantRows.map((row) => row.id));
  const targeted = grantRows.reduce(
    (total, row) => total.plus(row.amountCredits),
    ZERO,
  );

  await expireCredits({
    owner,
    transactionType: 'REFUND_CLAWBACK',
    reason: REFUND_CLAWBACK_REASON,
    idempotencyKey: `refund:${reversalId}`,
    metadata: {
      kind: 'refund_clawback',
      reversalId,
      organizationId,
      aiExpiredOriginalTransactionType: 'GRANT',
    },
    resolveMagnitude: async ({ tx, balance }) => {
      const surviving = await survivingCreditsForEntryIds(
        tx,
        owner,
        grantIds,
        balance,
      );
      const clamped = decimalMin(surviving, targeted);
      return clamped.greaterThan(0) ? clamped : ZERO;
    },
  });
}

/**
 * Release the seat a refunded `SEAT_PRORATION` bought. Deliberately does NOT
 * cancel the org subscription — only one seat was reversed.
 *
 * The seat ALLOCATION reduction is free: `paidSeats` counts SUCCEEDED
 * SEAT_PRORATION charges in the period, so flipping this charge to REFUNDED in
 * `recomputeChargeAggregate` already dropped it by one.
 *
 * GUARDRAILS. Removing a member from an org is driven by an unauthenticated
 * webhook, so the destructive branch is gated: never touch the org OWNER, and
 * never touch a member whose `organizationUser.createdAt` predates the seat
 * charge (they did not join via this invite). Every skip is logged with a reason,
 * and a charge with no invite linkage takes no destructive action at all.
 */
async function releaseRefundedSeat(params: {
  owner: LedgerOwner;
  charge: RefundableCharge;
  reversal: NormalizedReversal;
  now: Date;
}): Promise<SeatReleaseOutcome> {
  const { charge, reversal, now } = params;
  const untouched: SeatReleaseOutcome = {
    inviteRevoked: false,
    memberRemoved: false,
    memberUserId: null,
    needsReviewReason: null,
  };

  const metadataInviteExternalId = readUserInviteId(charge.metadata);
  const currentPaymentOwner = await prisma.userInvite.findUnique({
    where: { seatPaymentIntentId: charge.stripePaymentIntentId },
    select: {
      id: true,
      externalId: true,
      status: true,
      organizationId: true,
      redeemedByUserId: true,
      acceptedByUserId: true,
    },
  });
  let invite =
    currentPaymentOwner ??
    (metadataInviteExternalId === null
      ? null
      : await prisma.userInvite.findUnique({
          where: { externalId: metadataInviteExternalId },
          select: {
            id: true,
            externalId: true,
            status: true,
            organizationId: true,
            redeemedByUserId: true,
            acceptedByUserId: true,
          },
        }));
  if (!invite && metadataInviteExternalId === null) {
    log.warn('Refund: seat proration charge has no invite linkage', {
      paymentIntentId: charge.stripePaymentIntentId,
      reversalId: reversal.reversalId,
    });
    return {
      ...untouched,
      needsReviewReason: 'seat_proration_refund_without_invite_linkage',
    };
  }
  if (!invite) {
    log.warn('Refund: linked invite no longer exists', {
      paymentIntentId: charge.stripePaymentIntentId,
      inviteExternalId: metadataInviteExternalId,
    });
    return untouched;
  }
  const inviteExternalId =
    currentPaymentOwner?.externalId ?? metadataInviteExternalId;
  if (inviteExternalId === null) {
    return {
      ...untouched,
      needsReviewReason: 'seat_proration_refund_without_invite_linkage',
    };
  }

  // TENANCY GUARD. The current PaymentIntent owner (or legacy metadata fallback)
  // drives destructive, cross-tenant-capable writes from an UNAUTHENTICATED
  // webhook. Never act on an invite belonging to a different organization than
  // the charged account — stale or tampered linkage must degrade to review.
  const chargeOrganizationId = charge.billingAccount.organizationId;
  if (
    chargeOrganizationId === null ||
    invite.organizationId === null ||
    invite.organizationId !== chargeOrganizationId
  ) {
    log.warn('Refund: seat invite org does not match the charged account', {
      paymentIntentId: charge.stripePaymentIntentId,
      inviteExternalId,
      inviteOrganizationId: invite.organizationId,
      chargeOrganizationId,
    });
    return {
      ...untouched,
      needsReviewReason: 'seat_proration_refund_invite_org_mismatch',
    };
  }

  // Unredeemed: revoking is enough — `occupiedSeats` drops and no membership
  // exists to unwind. If redemption wins the row-lock race, reload its committed
  // state and continue into member teardown.
  const release = await revokeOrReloadRefundedSeatInvite(prisma, invite, now);
  if (release.kind === 'revoked') {
    log.info('Refund: revoked unredeemed seat invite', {
      inviteExternalId,
      paymentIntentId: charge.stripePaymentIntentId,
    });
    return { ...untouched, inviteRevoked: true };
  }
  if (release.kind === 'missing') return untouched;
  invite = release.invite;

  if (
    invite.status !== 'REDEEMED' ||
    (invite.acceptedByUserId ?? invite.redeemedByUserId) === null ||
    invite.organizationId === null
  ) {
    log.info(
      'Refund: invite is neither active nor redeemed; nothing to release',
      {
        inviteExternalId,
        status: invite.status,
      },
    );
    return untouched;
  }

  const organizationId = invite.organizationId;
  const memberUserId = invite.acceptedByUserId ?? invite.redeemedByUserId;
  if (memberUserId === null) return untouched;
  const membership = await prisma.organizationUser.findUnique({
    where: {
      organizationId_userId: { organizationId, userId: memberUserId },
    },
    select: { role: true, createdAt: true },
  });
  if (!membership) {
    log.info('Refund: redeeming member is no longer in the org', {
      inviteExternalId,
      organizationId,
    });
    return untouched;
  }
  if (membership.role === 'OWNER') {
    log.warn('Refund: refusing to remove the org OWNER on a seat refund', {
      inviteExternalId,
      organizationId,
    });
    return untouched;
  }
  if (membership.createdAt < charge.createdAt) {
    log.warn('Refund: member predates the seat charge; not removing', {
      inviteExternalId,
      organizationId,
      memberJoinedAt: membership.createdAt.toISOString(),
      chargedAt: charge.createdAt.toISOString(),
    });
    return untouched;
  }

  // The org subscription's cycle marker, needed to target exactly this cycle's
  // membership allotment in the removed member's own wallet.
  const subscription =
    charge.billingSubscriptionId === null
      ? null
      : await prisma.billingSubscription.findUnique({
          where: { id: charge.billingSubscriptionId },
          select: { currentPeriodStart: true },
        });

  // Compare-and-delete the exact row that passed the role and age guards. A
  // concurrent promotion or remove/re-add must never let this stale webhook
  // snapshot delete the replacement membership.
  // The departure also ends the member's shared artifact republish grants in
  // the organization, in the same transaction. The organization is locked
  // first, as every other membership writer does (CAN-5640).
  const deletion = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`,
    );
    const deleted = await deleteRefundedMembershipIfUnchanged(tx, {
      organizationId,
      userId: memberUserId,
      role: membership.role,
      createdAt: membership.createdAt,
    });
    if (deleted.kind === 'removed')
      await revokeSharedArtifactGrantsOnOrganizationDeparture(tx, {
        organizationId,
        userId: memberUserId,
      });
    return deleted;
  });
  invalidateModelPolicyForUser(memberUserId);
  if (deletion.kind === 'missing') {
    log.info('Refund: membership already gone; nothing to remove', {
      inviteExternalId,
      organizationId,
    });
    return untouched;
  }
  if (deletion.kind === 'changed') {
    log.warn('Refund: membership changed while the refund was reconciled', {
      inviteExternalId,
      organizationId,
    });
    return {
      ...untouched,
      needsReviewReason: 'seat_proration_refund_membership_changed',
    };
  }
  log.info('Refund: removed member whose seat was refunded', {
    inviteExternalId,
    organizationId,
  });

  await clawBackMemberMembershipAllotment({
    memberUserId,
    organizationId,
    cycleStart: subscription?.currentPeriodStart ?? null,
    reversalId: reversal.reversalId,
  });

  return {
    inviteRevoked: false,
    memberRemoved: true,
    memberUserId,
    needsReviewReason: null,
  };
}

/**
 * The one reconciliation path every refund and dispute funnels through.
 *
 * Returns `null` for an expected skip (no matching `BillingCharge`), so the
 * caller returns and the route still replies 200.
 */
async function reconcileReversal(
  reversal: NormalizedReversal,
): Promise<ReversalOutcome | null> {
  const now = new Date();

  // 1. Resolve the charge. A PaymentIntent we never recorded is an expected skip
  //    (e.g. a refund on a charge created outside Canopy).
  const charge = await prisma.billingCharge.findUnique({
    where: { stripePaymentIntentId: reversal.paymentIntentId },
    include: { billingAccount: true },
  });
  if (!charge) {
    log.warn('Skipping reversal: no billing charge for PaymentIntent', {
      paymentIntentId: reversal.paymentIntentId,
      reversalId: reversal.reversalId,
    });
    return null;
  }
  const owner = ownerFromBillingAccount(charge.billingAccount);

  // First-SUCCEEDED signal for email dedup, read BEFORE the upsert — the same
  // read-before-write pattern `charge-service.ts` documents.
  const priorRefund = await prisma.billingRefund.findUnique({
    where: { stripeRefundId: reversal.reversalId },
    select: { status: true },
  });
  //
  // ACCEPTED RACE: this read is not serialized, so two concurrent deliveries of
  // the same SUCCEEDED reversal can both compute `isFirstSuccess`. The blast
  // radius is bounded to a duplicate notification — every write it gates is
  // independently idempotent (the ledger on `refund:<reversalId>`, the charge
  // aggregate under its row lock, and each status transition via conditional
  // `updateMany`). `charge-service.ts` documents the same accepted race on its
  // own `priorCharge` read. It is deliberately NOT used to decide any status
  // write; see the upsert below.
  const isFirstSuccess =
    reversal.status === 'SUCCEEDED' && priorRefund?.status !== 'SUCCEEDED';

  // 2. Upsert the reversal row. Redelivery is a no-op; an out-of-order
  //    `refund.updated` arriving before `refund.created` simply creates the row.
  await prisma.billingRefund.upsert({
    where: { stripeRefundId: reversal.reversalId },
    create: {
      billingChargeId: charge.id,
      stripeRefundId: reversal.reversalId,
      kind: reversal.kind,
      status: reversal.status,
      amountUsd: reversal.amountUsd,
      currency: reversal.currency,
      reason: reversal.reason,
    },
    // `status` is deliberately ABSENT from the update path. A late or RETRIED
    // `refund.created` carries the ORIGINAL `pending` snapshot, and writing that
    // over a terminal row silently erases a completed reversal: the aggregate
    // re-sums only SUCCEEDED rows, so `amountRefundedUsd` resets to $0,
    // `refundedAt` clears, and the charge is dragged back from REFUNDED to
    // SUCCEEDED — reporting a genuinely refunded charge as fully paid while the
    // clawed-back credits stay gone, with nothing arriving to heal it.
    //
    // Deciding this from a pre-read (`priorRefund`) would be TOCTOU: two
    // deliveries for the same reversal can both observe no row and both include
    // `status`, so whichever commits second still regresses the row. Letting the
    // DB choose create-vs-update, and advancing `status` only in the guarded
    // statement below, removes the read from the decision entirely.
    update: {
      amountUsd: reversal.amountUsd,
      currency: reversal.currency,
      reason: reversal.reason,
    },
  });

  // PENDING is therefore only ever written at CREATE time. Every other status
  // may legally advance an existing row — FAILED over PENDING, and the
  // dispute-unwind CANCELED over SUCCEEDED, both still apply.
  //
  // The one regression this must additionally refuse is a stale redelivered
  // `succeeded` landing after a `refund.failed` withdrawal: Stripe never moves a
  // refund FAILED → SUCCEEDED (a failed refund stays failed; a retry gets a new
  // `re_` id), so that transition can only be a reordered redelivery, and
  // honouring it would fold the reversal back into the aggregate and re-flip the
  // charge to REFUNDED for money that came back to us. Expressed as a predicate
  // on the writing statement so Postgres evaluates it against the live row.
  //
  // CANCELED is deliberately NOT guarded the same way: a genuinely re-opened
  // dispute must be able to re-reconcile, and blocking that would under-report a
  // real second withdrawal.
  //
  // The `count` is load-bearing, not incidental. A zero here means the predicate
  // refused the write — the row is terminally FAILED — which is the signal that
  // THIS delivery is stale. Everything downstream (the teardown branch, the
  // notifications) must key off what the row actually says, not off the status
  // the event claims, or a stale redelivery still drives side effects against a
  // reversal that Stripe's final word says failed.
  let staleSuccess = false;
  if (reversal.status !== 'PENDING') {
    const advanced = await prisma.billingRefund.updateMany({
      where: {
        stripeRefundId: reversal.reversalId,
        ...(reversal.status === 'SUCCEEDED'
          ? { status: { not: 'FAILED' } }
          : {}),
      },
      data: { status: reversal.status },
    });
    // The row was just upserted, so it certainly exists: the only way to match
    // nothing is the `not: 'FAILED'` predicate rejecting it.
    staleSuccess = reversal.status === 'SUCCEEDED' && advanced.count === 0;
  }

  if (staleSuccess) {
    log.warn('Refund: ignoring stale SUCCEEDED redelivery over a FAILED row', {
      paymentIntentId: charge.stripePaymentIntentId,
      reversalId: reversal.reversalId,
    });
    await prisma.billingRefund.updateMany({
      where: { stripeRefundId: reversal.reversalId },
      data: { reconciledAt: now },
    });
    // `isFirstSuccess: false` deliberately — the reversal never became
    // successful, so this must not re-send `refund-processed` to a customer
    // whose refund actually failed.
    return { charge, owner, isFirstSuccess: false };
  }

  // 3. Recompute the convergent charge aggregate.
  const refundedTotalUsd = await recomputeChargeAggregate(charge, now);

  // 4. Only a SUCCEEDED reversal has downstream consequences. A PENDING or
  //    FAILED one contributes $0 and leaves credits/subscriptions alone.
  if (reversal.status !== 'SUCCEEDED') {
    // A reversal reverting OUT of SUCCEEDED (Stripe `refund.failed` after an
    // initially successful refund, or a won/withdrawn dispute) restores the
    // charge aggregate in step 3, but the downstream effect is one-way: a
    // cancelled subscription stays CANCELED, a deleted `organizationUser` stays
    // deleted, and clawed-back credits stay clawed back.
    //
    // CREDIT_TOP_UP is included, but ONLY off the dispute-unwind path. The
    // re-grant in `handleStripeDisputeClosed` is the only thing that restores
    // credits, and it runs exclusively there — so a top-up refund that succeeds
    // and is then withdrawn by `refund.failed` (Stripe does fail refunds after
    // the fact when the bank rejects the credit) returns the charge to SUCCEEDED
    // while the credits stay gone: the customer paid and holds nothing, and that
    // must not be silent.
    //
    // A won dispute reaches this same branch (`kind: DISPUTE`, `status: CANCELED`
    // over a SUCCEEDED row) but DOES regrant moments later, so escalating there
    // would file a "credits were not regranted" ticket for credits that were —
    // and a human acting on it would double-grant. Excluded explicitly.
    const isDisputeUnwind =
      reversal.kind === 'DISPUTE' && reversal.status === 'CANCELED';
    if (
      priorRefund?.status === 'SUCCEEDED' &&
      (charge.kind === 'SUBSCRIPTION_RENEWAL' ||
        charge.kind === 'SEAT_PRORATION' ||
        // A plan-change reversal is flagged rather than applied (see the switch
        // below), so its withdrawal is exactly as manual: support may already
        // have downgraded the org by hand off the first alert, and the charge
        // just returned to SUCCEEDED underneath them.
        charge.kind === 'PLAN_CHANGE_PRORATION' ||
        (charge.kind === 'CREDIT_TOP_UP' && !isDisputeUnwind))
    ) {
      log.warn('Refund: reversal withdrawn; entitlement needs manual restore', {
        paymentIntentId: charge.stripePaymentIntentId,
        reversalId: reversal.reversalId,
        chargeKind: charge.kind,
        newStatus: reversal.status,
      });
      await safeEnqueueBillingEmail(owner, 'refund-needs-review', {
        paymentIntentId: charge.stripePaymentIntentId,
        reason:
          charge.kind === 'CREDIT_TOP_UP'
            ? 'reversal_withdrawn_credits_not_regranted'
            : 'reversal_withdrawn_entitlement_not_restored',
      });
    }
    await prisma.billingRefund.updateMany({
      where: { stripeRefundId: reversal.reversalId },
      data: { reconciledAt: now },
    });
    return { charge, owner, isFirstSuccess };
  }

  let clawedBack: Prisma.Decimal | null = null;
  let needsReviewReason: string | null = null;
  let subscriptionCanceled = false;
  let seatOutcome: SeatReleaseOutcome = {
    inviteRevoked: false,
    memberRemoved: false,
    memberUserId: null,
    needsReviewReason: null,
  };

  // Is the charge now FULLY reversed? Compared against the CUMULATIVE total, so
  // two partials that together cover the charge DO trigger the teardown, and an
  // over-refund still counts as full.
  //
  // This gate exists because the entitlement teardowns below are all-or-nothing
  // and irreversible in practice: cancelling a subscription ends its historical
  // row; releasing a seat deletes the `organizationUser` row. A partial goodwill refund (a routine support
  // action) must not do either. It would also contradict step 3, which
  // deliberately keeps a partially refunded charge SUCCEEDED — the charge would
  // report "still paid" while the subscription it paid for was cancelled.
  //
  // `CREDIT_TOP_UP` is deliberately NOT gated: its clawback is already
  // proportional to the refunded ratio and clamped to surviving credits, so a
  // partial refund correctly claws back a partial amount.
  // The `greaterThan(0)` half matters: `greaterThanOrEqualTo` alone is true for a
  // $0 charge, which would tear down entitlements for a reversal that never
  // happened. `recomputeChargeAggregate` carries the same `hasReversal` guard.
  const isFullyReversed =
    refundedTotalUsd.greaterThan(0) &&
    refundedTotalUsd.greaterThanOrEqualTo(charge.amountUsd);

  // Read BEFORE the teardown so step 5 can tell whether this reversal actually
  // moved THIS owner's credit balance. `credit.pool` carries `balanceCredits`
  // and nothing else, so it is a balance signal — not a generic "billing
  // changed" ping. Several reconcile paths legitimately leave this owner's
  // balance untouched (a seat reversal claws back the removed MEMBER's wallet,
  // not the org's), and firing a no-op balance event on those paths trains
  // clients to treat the signal as meaningless.
  const balanceBefore = await getRawBalance(owner);

  switch (charge.kind) {
    case 'CREDIT_TOP_UP': {
      const result = await clawBackTopUpCredits({
        owner,
        charge,
        reversal,
        refundedTotalUsd,
      });
      clawedBack = result.clawedBack;
      if (result.shortfall) {
        needsReviewReason = 'refund_clawback_exceeded_surviving_credits';
      }
      break;
    }
    case 'SUBSCRIPTION_RENEWAL': {
      if (!isFullyReversed) {
        log.info(
          'Refund: partial renewal refund; not cancelling subscription',
          {
            paymentIntentId: charge.stripePaymentIntentId,
            reversalId: reversal.reversalId,
            refundedTotalUsd: refundedTotalUsd.toString(),
            chargeAmountUsd: charge.amountUsd.toString(),
          },
        );
        needsReviewReason = 'partial_refund_on_subscription_renewal';
        break;
      }
      subscriptionCanceled = await cancelRefundedSubscription({
        owner,
        charge,
        now,
      });
      break;
    }
    case 'SEAT_PRORATION': {
      if (!isFullyReversed) {
        log.info('Refund: partial seat refund; not releasing the seat', {
          paymentIntentId: charge.stripePaymentIntentId,
          reversalId: reversal.reversalId,
          refundedTotalUsd: refundedTotalUsd.toString(),
          chargeAmountUsd: charge.amountUsd.toString(),
        });
        needsReviewReason = 'partial_refund_on_seat_proration';
        break;
      }
      seatOutcome = await releaseRefundedSeat({ owner, charge, reversal, now });
      if (seatOutcome.needsReviewReason) {
        needsReviewReason = seatOutcome.needsReviewReason;
      }
      break;
    }
    case 'PLAN_CHANGE_PRORATION': {
      // Deliberately NOT torn down automatically, and deliberately NOT left to
      // `default:` either. The charge bought a tier flip that also raised every
      // member's per-seat credit allotment. Undoing it would need a downgrade
      // path — which `plan-change-service.ts` refuses outright as out of scope —
      // plus an allotment clawback that does not exist (`ensureMembershipAllotmentGrant`
      // grants `max(0, …)`, so credits already handed out never come back). A
      // half-applied teardown is worse than none. What must NOT happen is
      // silence: without this branch a refunded or disputed upgrade fell through
      // to the pure-ledger default and left the org on a tier it did not pay for
      // with nothing raised for an operator.
      needsReviewReason = isFullyReversed
        ? 'refund_on_plan_change_proration'
        : 'partial_refund_on_plan_change_proration';
      log.warn('Refund: plan-change proration reversed; tier left in place', {
        paymentIntentId: charge.stripePaymentIntentId,
        reversalId: reversal.reversalId,
        billingSubscriptionId: charge.billingSubscriptionId,
        productKey: charge.productKey,
        refundedTotalUsd: refundedTotalUsd.toString(),
        chargeAmountUsd: charge.amountUsd.toString(),
        isFullyReversed,
      });
      break;
    }
    default:
      // ONE_TIME (and any future pure-ledger kind): the charge-status flip in
      // step 3 IS the whole reconciliation — no credits, subscription, or seat.
      break;
  }

  // 5. Push a `credit.pool` signal so an open billing page refetches live.
  //    Best-effort and keyed on the reversal id, so a redelivery is dropped
  //    server-side and the client is signalled exactly once.
  const balanceAfter = await getRawBalance(owner);
  if (balanceAfter !== balanceBefore) {
    await publishCreditPoolEvent(
      owner,
      balanceAfter,
      `refund:${reversal.reversalId}`,
    );
  }
  // A seat reversal claws back the REMOVED MEMBER's own wallet, which is a
  // different owner scope than the org that was charged. Signal them too, or
  // their open billing page never learns the balance changed.
  if (seatOutcome.memberUserId !== null) {
    const memberOwner: LedgerOwner = { userId: seatOutcome.memberUserId };
    await publishCreditPoolEvent(
      memberOwner,
      await getRawBalance(memberOwner),
      // Distinct from the owner key above: `publishRealtimeEvent` dedups on a
      // GLOBALLY unique `event_id`, not one scoped per owner, so sharing the key
      // would let the owner publish swallow the member's.
      `refund:${reversal.reversalId}:member:${seatOutcome.memberUserId}`,
    );
  }

  // 6. Notifications, deduped on the first SUCCEEDED transition, then stamp
  //    `reconciledAt`.
  if (isFirstSuccess) {
    await safeEnqueueBillingEmail(owner, 'refund-processed', {
      amountUsd: reversal.amountUsd.toNumber(),
      paymentIntentId: charge.stripePaymentIntentId,
      creditsClawedBack: clawedBack ? clawedBack.toNumber() : null,
      isDispute: reversal.kind === 'DISPUTE',
    });
    // The `subscription-refund-canceled` and `seat-refund-released` emails were
    // retired with subscription tiers: their copy describes a subscription that
    // no longer exists. The outcome is logged for support instead.
    if (subscriptionCanceled) {
      log.info('Refund: renewal refund canceled the subscription row', {
        paymentIntentId: charge.stripePaymentIntentId,
        reversalId: reversal.reversalId,
        productKey: charge.productKey,
        amountUsd: reversal.amountUsd.toString(),
      });
    }
    if (seatOutcome.inviteRevoked || seatOutcome.memberRemoved) {
      log.info('Refund: seat refund released the seat', {
        paymentIntentId: charge.stripePaymentIntentId,
        reversalId: reversal.reversalId,
        inviteRevoked: seatOutcome.inviteRevoked,
        memberRemoved: seatOutcome.memberRemoved,
      });
    }
    if (needsReviewReason) {
      await safeEnqueueBillingEmail(owner, 'refund-needs-review', {
        paymentIntentId: charge.stripePaymentIntentId,
        reason: needsReviewReason,
      });
    }
  }

  // `creditsClawedBackCredits` is deliberately NOT written here — it is stamped
  // inside the owner-locked transaction in `clawBackTopUpCredits`, so that a
  // concurrent reversal's netting read cannot observe a stale zero. Writing it
  // again here would reintroduce a second, unsynchronized source of truth.
  await prisma.billingRefund.updateMany({
    where: { stripeRefundId: reversal.reversalId },
    data: { reconciledAt: now },
  });

  return { charge, owner, isFirstSuccess };
}

/**
 * Handle `refund.created` / `refund.updated` / `refund.failed`. All three share
 * one handler because they carry the same object and only differ in the status
 * it reports — the upsert + recompute converge whichever arrives first.
 */
export async function handleStripeRefund(refund: Stripe.Refund): Promise<void> {
  const paymentIntentId = paymentIntentIdFrom(refund.payment_intent);
  if (!paymentIntentId) {
    log.warn('Skipping refund: no PaymentIntent reference', {
      refundId: refund.id,
    });
    return;
  }
  if (refund.currency !== 'usd') {
    log.warn('Recording non-USD refund with USD minor-unit assumption', {
      refundId: refund.id,
      currency: refund.currency,
    });
  }
  await reconcileReversal({
    paymentIntentId,
    reversalId: refund.id,
    kind: 'REFUND',
    status: refundStatusFrom(refund.status),
    amountUsd: usdFromMinorUnits(refund.amount),
    currency: refund.currency,
    reason: refund.reason ?? null,
  });
}

/**
 * Dispute statuses where Stripe has ACTUALLY withdrawn the funds, so the charge
 * must be reconciled as a reversal.
 *
 * The `warning_*` statuses are the critical exclusion. Stripe fires
 * `charge.dispute.created` for inquiries and early fraud warnings
 * (`warning_needs_response`, `warning_under_review`) where **no money moves** —
 * they are a request for evidence, not a chargeback. Reconciling one as a
 * reversal would claw back credits, cancel the subscription, remove an org
 * member, and disable auto-top-up for funds the account never lost. `prevented`
 * likewise means the dispute was stopped before any withdrawal.
 */
const FUNDS_WITHDRAWN_DISPUTE_STATUSES: readonly Stripe.Dispute.Status[] = [
  'needs_response',
  'under_review',
  'lost',
] as const;

/**
 * Dispute close statuses meaning the account keeps (or never lost) the money, so
 * any reversal recorded at `created` time must be UNWOUND.
 *
 * `warning_closed` / `prevented` matter as much as `won`: if an inquiry ever did
 * get reconciled (a row written before this guard existed, or a status
 * transition we did not anticipate), these are the only events that will ever
 * arrive to undo it. Treating them as "non-terminal" and ignoring them is what
 * made a phantom reversal permanent.
 */
const DISPUTE_UNWIND_STATUSES: readonly Stripe.Dispute.Status[] = [
  'won',
  'warning_closed',
  'prevented',
] as const;

/**
 * Handle `charge.dispute.created`. A chargeback is treated as a full reversal of
 * the disputed amount (the funds are withdrawn immediately), plus a hard stop on
 * auto-top-up so the account cannot keep drafting the disputed card.
 *
 * Gated on `FUNDS_WITHDRAWN_DISPUTE_STATUSES` — an inquiry / early fraud warning
 * withdraws nothing and must not trigger any of that.
 */
export async function handleStripeDisputeCreated(
  dispute: Stripe.Dispute,
): Promise<void> {
  const paymentIntentId = paymentIntentIdFrom(dispute.payment_intent);
  if (!paymentIntentId) {
    log.warn('Skipping dispute: no PaymentIntent reference', {
      disputeId: dispute.id,
    });
    return;
  }
  if (!FUNDS_WITHDRAWN_DISPUTE_STATUSES.includes(dispute.status)) {
    log.info('Dispute inquiry with no funds withdrawn; not reconciling', {
      disputeId: dispute.id,
      status: dispute.status,
      paymentIntentId,
    });
    return;
  }
  if (dispute.currency.toLowerCase() !== 'usd') {
    log.warn('Dispute in a non-USD currency; assuming 2-decimal minor units', {
      disputeId: dispute.id,
      currency: dispute.currency,
      paymentIntentId,
    });
  }
  const outcome = await reconcileReversal({
    paymentIntentId,
    reversalId: dispute.id,
    kind: 'DISPUTE',
    status: 'SUCCEEDED',
    amountUsd: usdFromMinorUnits(dispute.amount),
    currency: dispute.currency,
    reason: dispute.reason,
  });
  if (!outcome) {
    return;
  }

  // Disable auto-top-up, mirroring the auto-disable write in
  // `auto-top-up-service.ts`. Conditional so the notification fires once.
  const disabled = await prisma.billingAccount.updateMany({
    where: { id: outcome.charge.billingAccountId, autoTopUpEnabled: true },
    data: {
      autoTopUpEnabled: false,
      autoTopUpDisabledReason: CHARGEBACK_DISABLED_REASON,
    },
  });
  if (disabled.count > 0) {
    log.warn('Dispute: disabled auto-top-up after chargeback', {
      billingAccountId: outcome.charge.billingAccountId,
      disputeId: dispute.id,
    });
    await safeEnqueueBillingEmail(outcome.owner, 'auto-top-up-disabled', {
      reason: CHARGEBACK_DISABLED_REASON,
    });
  }
}

/**
 * Handle `charge.dispute.closed`.
 *
 *   - `won` / `warning_closed` / `prevented` → reverse the reversal: the row
 *     flips to CANCELED, the aggregate recomputes to `$0`, the charge returns to
 *     SUCCEEDED, and any clawed-back credits are re-granted. Auto-top-up stays
 *     DISABLED deliberately — the user re-enables it, so a won dispute never
 *     silently resumes drafting the card.
 *
 *     `warning_closed` / `prevented` share this path because they are the ONLY
 *     events that can ever undo a reversal recorded for an inquiry. They are
 *     no-ops in the normal case (no reversal row exists, since
 *     `handleStripeDisputeCreated` refuses to reconcile `warning_*`), which is
 *     exactly what makes them safe to run unconditionally.
 *   - `lost` → RECONCILE (not a no-op). It is tempting to assume
 *     `charge.dispute.created` already recorded the reversal, but that is no
 *     longer guaranteed: `created` deliberately skips `warning_*` inquiries, and
 *     an inquiry that escalates does so on the SAME dispute object via
 *     `charge.dispute.updated`. If that event is missing (or was not yet
 *     subscribed), `closed: lost` is the last chance to reconcile funds the
 *     network has already taken. Delegating is safe because the reconciler
 *     upserts on `stripeRefundId` and recomputes the aggregate rather than
 *     incrementing, so a dispute already reconciled at `created`/`updated` time
 *     converges to the same state instead of double counting.
 *   - anything else (still open / under review) → nothing to reconcile.
 */
export async function handleStripeDisputeClosed(
  dispute: Stripe.Dispute,
  options?: { verifyCurrent?: boolean },
): Promise<void> {
  if (options?.verifyCurrent) {
    const stripe = getStripeClient();
    if (!stripe)
      throw new Error('Cannot verify current dispute without Stripe');
    dispute = await stripe.disputes.retrieve(dispute.id);
  }
  const fullyReinstated = hasFullDisputeReinstatement(dispute);
  if (dispute.status === 'lost' && !fullyReinstated) {
    log.info('Dispute lost; reconciling the withdrawal', {
      disputeId: dispute.id,
    });
    await handleStripeDisputeCreated(dispute);
    const paymentIntentId = paymentIntentIdFrom(dispute.payment_intent);
    if (paymentIntentId)
      await modelLibrary.reconcileDispute(paymentIntentId, dispute.id, true);
    return;
  }
  if (!DISPUTE_UNWIND_STATUSES.includes(dispute.status) && !fullyReinstated) {
    log.info('Ignoring non-terminal dispute close', {
      disputeId: dispute.id,
      status: dispute.status,
    });
    return;
  }

  const paymentIntentId = paymentIntentIdFrom(dispute.payment_intent);
  if (!paymentIntentId) {
    log.warn('Skipping dispute close: no PaymentIntent reference', {
      disputeId: dispute.id,
    });
    return;
  }
  if (dispute.currency.toLowerCase() !== 'usd') {
    log.warn(
      'Dispute close in a non-USD currency; assuming 2-decimal minor units',
      {
        disputeId: dispute.id,
        currency: dispute.currency,
        paymentIntentId,
      },
    );
  }

  // How much was actually clawed back, read BEFORE the reconcile (which does not
  // touch this column) so the re-grant can restore exactly that magnitude.
  const priorRefund = await prisma.billingRefund.findUnique({
    where: { stripeRefundId: dispute.id },
    select: { creditsClawedBackCredits: true },
  });

  const outcome = await reconcileReversal({
    paymentIntentId,
    reversalId: dispute.id,
    kind: 'DISPUTE',
    status: 'CANCELED',
    amountUsd: usdFromMinorUnits(dispute.amount),
    currency: dispute.currency,
    reason: dispute.reason,
  });
  if (!outcome) {
    return;
  }

  const clawedBack = priorRefund?.creditsClawedBackCredits ?? null;
  if (clawedBack && clawedBack.greaterThan(0)) {
    // `credit()` is idempotent on the generic key, so a redelivered
    // `charge.dispute.closed` re-grants exactly once.
    const result = await credit({
      owner: outcome.owner,
      amountCredits: clawedBack,
      transactionType: 'REFUND',
      reason: 'dispute_won_regrant',
      idempotencyKey: `dispute-won:${dispute.id}`,
      metadata: { kind: 'dispute_won_regrant', disputeId: dispute.id },
    });
    log.info('Dispute won: re-granted clawed-back credits', {
      disputeId: dispute.id,
      credits: clawedBack.toString(),
    });
    await publishCreditPoolEvent(
      outcome.owner,
      result.balanceAfterCredits,
      `dispute-won:${dispute.id}`,
    );
  }
  await modelLibrary.reconcileDispute(
    paymentIntentId,
    dispute.id,
    false,
    fullyReinstated,
  );
}
