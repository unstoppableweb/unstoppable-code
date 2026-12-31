import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';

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

const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

const ZERO = new Prisma.Decimal(0);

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

const LEDGER_CREDIT_SCALE = 6;

const REFUND_CANCEL_ERROR = 'refunded';

const REFUND_CLAWBACK_REASON = 'refund_clawback';

const CHARGEBACK_DISABLED_REASON = 'chargeback';

const MEMBERSHIP_ALLOTMENT_KIND = 'membership_allotment';

const LIVE_SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

type RefundableCharge = Prisma.BillingChargeGetPayload<{
  include: { billingAccount: true };
}>;

interface NormalizedReversal {
  paymentIntentId: string;
  reversalId: string;
  kind: BillingRefundKind;
  status: BillingRefundStatus;
  amountUsd: Prisma.Decimal;
  currency: string;
  reason: string | null;
}

interface SeatReleaseOutcome {
  inviteRevoked: boolean;
  memberRemoved: boolean;
  memberUserId: number | null;
  needsReviewReason: string | null;
}

interface ReversalOutcome {
  charge: RefundableCharge;
  owner: LedgerOwner;
  isFirstSuccess: boolean;
}

function usdFromMinorUnits(minorUnits: number): Prisma.Decimal {
  return new Prisma.Decimal(minorUnits).dividedBy(100);
}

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

function paymentIntentIdFrom(
  reference: string | Stripe.PaymentIntent | null,
): string | null {
  if (!reference) {
    return null;
  }
  return typeof reference === 'string' ? reference : reference.id;
}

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

function decimalMin(a: Prisma.Decimal, b: Prisma.Decimal): Prisma.Decimal {
  return a.lessThan(b) ? a : b;
}

async function recomputeChargeAggregate(
  charge: RefundableCharge,
  now: Date,
): Promise<Prisma.Decimal> {
  return await prisma.$transaction(
    async (tx) => {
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
    { timeout: 15_000 },
  );
}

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

  const rawRatio = refundedTotalUsd.dividedBy(charge.amountUsd);
  const ratio = rawRatio.greaterThan(1) ? new Prisma.Decimal(1) : rawRatio;

  const cumulativeTarget = grant.amountCredits
    .times(ratio)
    .toDecimalPlaces(LEDGER_CREDIT_SCALE);

  let shortfall = false;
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

  return {
    clawedBack: result ? new Prisma.Decimal(result.amountCredits).abs() : null,
    shortfall,
  };
}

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

  const subscription =
    charge.billingSubscriptionId === null
      ? null
      : await prisma.billingSubscription.findUnique({
          where: { id: charge.billingSubscriptionId },
          select: { currentPeriodStart: true },
        });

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

async function reconcileReversal(
  reversal: NormalizedReversal,
): Promise<ReversalOutcome | null> {
  const now = new Date();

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

  const priorRefund = await prisma.billingRefund.findUnique({
    where: { stripeRefundId: reversal.reversalId },
    select: { status: true },
  });
  const isFirstSuccess =
    reversal.status === 'SUCCEEDED' && priorRefund?.status !== 'SUCCEEDED';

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
    update: {
      amountUsd: reversal.amountUsd,
      currency: reversal.currency,
      reason: reversal.reason,
    },
  });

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
    return { charge, owner, isFirstSuccess: false };
  }

  const refundedTotalUsd = await recomputeChargeAggregate(charge, now);

  if (reversal.status !== 'SUCCEEDED') {
    const isDisputeUnwind =
      reversal.kind === 'DISPUTE' && reversal.status === 'CANCELED';
    if (
      priorRefund?.status === 'SUCCEEDED' &&
      (charge.kind === 'SUBSCRIPTION_RENEWAL' ||
        charge.kind === 'SEAT_PRORATION' ||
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

  const isFullyReversed =
    refundedTotalUsd.greaterThan(0) &&
    refundedTotalUsd.greaterThanOrEqualTo(charge.amountUsd);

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
      break;
  }

  const balanceAfter = await getRawBalance(owner);
  if (balanceAfter !== balanceBefore) {
    await publishCreditPoolEvent(
      owner,
      balanceAfter,
      `refund:${reversal.reversalId}`,
    );
  }
  if (seatOutcome.memberUserId !== null) {
    const memberOwner: LedgerOwner = { userId: seatOutcome.memberUserId };
    await publishCreditPoolEvent(
      memberOwner,
      await getRawBalance(memberOwner),
      `refund:${reversal.reversalId}:member:${seatOutcome.memberUserId}`,
    );
  }

  if (isFirstSuccess) {
    await safeEnqueueBillingEmail(owner, 'refund-processed', {
      amountUsd: reversal.amountUsd.toNumber(),
      paymentIntentId: charge.stripePaymentIntentId,
      creditsClawedBack: clawedBack ? clawedBack.toNumber() : null,
      isDispute: reversal.kind === 'DISPUTE',
    });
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

  await prisma.billingRefund.updateMany({
    where: { stripeRefundId: reversal.reversalId },
    data: { reconciledAt: now },
  });

  return { charge, owner, isFirstSuccess };
}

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

const FUNDS_WITHDRAWN_DISPUTE_STATUSES: readonly Stripe.Dispute.Status[] = [
  'needs_response',
  'under_review',
  'lost',
] as const;

const DISPUTE_UNWIND_STATUSES: readonly Stripe.Dispute.Status[] = [
  'won',
  'warning_closed',
  'prevented',
] as const;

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
