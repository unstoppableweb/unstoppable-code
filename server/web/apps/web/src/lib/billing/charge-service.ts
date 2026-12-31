import type Stripe from 'stripe';
import { isModelLibraryUnlockSource } from '@canopy/protocol';
import { modelLibrary } from '@/hosted/registry';

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import {
  BillingChargeKind,
  Prisma,
  type BillingChargeStatus,
} from '../../../generated/client';

import {
  findBillingAccountByStripeCustomerId,
  ownerFromBillingAccount,
} from './account-service';
import {
  makeSafeEnqueueBillingEmail,
  resolveBillingEmailOwnerContext,
} from './billing-email-recipients';
import { logSafely } from './billing-log';
import { publishCreditPoolEvent } from './credit-realtime-publish';
import { resolveOwnerCreditPriceUsd } from './entitlements';
import { credit, creditsFromUsdAtPrice } from './ledger-service';
import { getStripeClient } from './stripe';
import { stripeErrorLogFields } from './billing-errors';

const log = loggerFor('billing/charge-service');

const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

export type CanopyCreditTransactionType = 'PURCHASE' | 'AUTO_TOP_UP';

export interface CanopyChargeMetadata {
  canopyChargeKind: BillingChargeKind;
  canopyProductKey: string | null;
  canopyBillingSubscriptionId: number | null;
  canopySeatCount: number | null;
  canopyPeriodStart: Date | null;
  canopyPeriodEnd: Date | null;
  canopyCreditTransactionType: CanopyCreditTransactionType | null;
  canopyCreditBaseUsd: Prisma.Decimal | null;
  canopyCreditPricePerCreditUsd: Prisma.Decimal | null;
  canopyCreditAmount: Prisma.Decimal | null;
}

function parseChargeKind(value: string | undefined): BillingChargeKind | null {
  switch (value) {
    case BillingChargeKind.SUBSCRIPTION_RENEWAL:
    case BillingChargeKind.CREDIT_TOP_UP:
    case BillingChargeKind.ONE_TIME:
    case BillingChargeKind.SEAT_PRORATION:
    case BillingChargeKind.PLAN_CHANGE_PRORATION:
      return value;
    default:
      return null;
  }
}

function parseCreditTransactionType(
  value: string | undefined,
): CanopyCreditTransactionType | null {
  switch (value) {
    case 'PURCHASE':
    case 'AUTO_TOP_UP':
      return value;
    default:
      return null;
  }
}

function parseIntegerMetadata(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDecimalMetadata(
  value: string | undefined,
): Prisma.Decimal | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  try {
    const decimal = new Prisma.Decimal(trimmed);
    return decimal.isFinite() && decimal.greaterThanOrEqualTo(0)
      ? decimal
      : null;
  } catch {
    return null;
  }
}

function parseEpochSecondsMetadata(value: string | undefined): Date | null {
  if (value === undefined) {
    return null;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) {
    return null;
  }
  return new Date(seconds * 1000);
}

export function parseCanopyChargeMetadata(
  metadata: Stripe.Metadata | null,
): CanopyChargeMetadata | null {
  const kind = parseChargeKind(metadata?.canopyChargeKind);
  if (!kind) {
    return null;
  }
  return {
    canopyChargeKind: kind,
    canopyProductKey: metadata?.canopyProductKey ?? null,
    canopyBillingSubscriptionId: parseIntegerMetadata(
      metadata?.canopyBillingSubscriptionId,
    ),
    canopySeatCount: parseIntegerMetadata(metadata?.canopySeatCount),
    canopyPeriodStart: parseEpochSecondsMetadata(metadata?.canopyPeriodStart),
    canopyPeriodEnd: parseEpochSecondsMetadata(metadata?.canopyPeriodEnd),
    canopyCreditTransactionType: parseCreditTransactionType(
      metadata?.canopyCreditTransactionType,
    ),
    canopyCreditBaseUsd: parseDecimalMetadata(metadata?.canopyCreditBaseUsd),
    canopyCreditPricePerCreditUsd: parseDecimalMetadata(
      metadata?.canopyCreditPricePerCreditUsd,
    ),
    canopyCreditAmount: parseDecimalMetadata(metadata?.canopyCreditAmount),
  };
}

async function cardFieldsFromPaymentIntent(pi: Stripe.PaymentIntent): Promise<{
  cardBrand: string | null;
  cardLast4: string | null;
}> {
  const empty = { cardBrand: null, cardLast4: null };
  const latestCharge = pi.latest_charge;
  if (!latestCharge) {
    return empty;
  }

  let charge: Stripe.Charge;
  if (typeof latestCharge !== 'string') {
    charge = latestCharge;
  } else {
    const stripe = getStripeClient();
    if (!stripe) {
      return empty;
    }
    try {
      charge = await stripe.charges.retrieve(latestCharge);
    } catch (error) {
      log.warn('Skipping card fields: failed to retrieve latest charge', {
        paymentIntentId: pi.id,
        chargeId: latestCharge,
        error,
        ...stripeErrorLogFields(error),
      });
      return empty;
    }
  }

  const card = charge.payment_method_details?.card ?? null;
  return {
    cardBrand: card?.brand ?? null,
    cardLast4: card?.last4 ?? null,
  };
}

function stripeCustomerId(
  customer: Stripe.PaymentIntent['customer'],
): string | null {
  if (!customer) {
    return null;
  }
  return typeof customer === 'string' ? customer : customer.id;
}

const TERMINAL_CHARGE_STATUSES: readonly BillingChargeStatus[] = [
  'SUCCEEDED',
  'REFUNDED',
];

function chargeAmountMinorUnits(
  pi: Stripe.PaymentIntent,
  status: BillingChargeStatus,
): number {
  return status === 'SUCCEEDED' ? pi.amount_received : pi.amount;
}

export async function recordChargeFromPaymentIntent(
  pi: Stripe.PaymentIntent,
  status: 'SUCCEEDED' | 'FAILED',
): Promise<void> {
  const customerId = stripeCustomerId(pi.customer);
  if (!customerId) {
    log.warn('Skipping charge: PaymentIntent has no customer', {
      paymentIntentId: pi.id,
    });
    return;
  }

  const account = await findBillingAccountByStripeCustomerId(customerId);
  if (!account) {
    log.warn('Skipping charge: no billing account for Stripe customer', {
      paymentIntentId: pi.id,
      stripeCustomerId: customerId,
    });
    return;
  }

  const metadata = parseCanopyChargeMetadata(pi.metadata ?? null);
  if (!metadata) {
    log.warn('Skipping charge: PaymentIntent missing valid canopyChargeKind', {
      paymentIntentId: pi.id,
      billingAccountId: account.id,
    });
    return;
  }

  const chargeStatus: BillingChargeStatus = status;
  const amountMinorUnits = chargeAmountMinorUnits(pi, chargeStatus);
  if (pi.currency !== 'usd') {
    log.warn('Recording non-USD charge with USD minor-unit assumption', {
      paymentIntentId: pi.id,
      currency: pi.currency,
    });
  }
  const amountUsd = new Prisma.Decimal(amountMinorUnits).dividedBy(100);
  const failureMessage =
    status === 'FAILED' ? (pi.last_payment_error?.message ?? null) : null;
  const cardFields = await cardFieldsFromPaymentIntent(pi);

  const createData = {
    billingAccountId: account.id,
    billingSubscriptionId: metadata.canopyBillingSubscriptionId,
    kind: metadata.canopyChargeKind,
    productKey: metadata.canopyProductKey,
    stripePaymentIntentId: pi.id,
    amountUsd,
    currency: pi.currency,
    status: chargeStatus,
    seatCount: metadata.canopySeatCount,
    periodStart: metadata.canopyPeriodStart,
    periodEnd: metadata.canopyPeriodEnd,
    cardBrand: cardFields.cardBrand,
    cardLast4: cardFields.cardLast4,
    failureMessage,
    ...(isModelLibraryUnlockSource(pi.metadata?.canopyUnlockSource) ||
    metadata.canopyCreditPricePerCreditUsd != null ||
    metadata.canopyCreditAmount != null
      ? {
          metadata: {
            ...(isModelLibraryUnlockSource(pi.metadata?.canopyUnlockSource)
              ? { canopyUnlockSource: pi.metadata.canopyUnlockSource }
              : {}),
            ...(metadata.canopyCreditPricePerCreditUsd != null
              ? {
                  creditPriceUsd:
                    metadata.canopyCreditPricePerCreditUsd.toString(),
                }
              : {}),
            ...(metadata.canopyCreditAmount != null
              ? { creditAmount: metadata.canopyCreditAmount.toString() }
              : {}),
          },
        }
      : {}),
  };

  const priorCharge = await prisma.billingCharge.findUnique({
    where: { stripePaymentIntentId: pi.id },
    select: { status: true, metadata: true },
  });
  const existingMetadata =
    priorCharge?.metadata !== null &&
    typeof priorCharge?.metadata === 'object' &&
    !Array.isArray(priorCharge.metadata)
      ? priorCharge.metadata
      : {};
  const snapshotUpdate = createData.metadata
    ? { metadata: { ...createData.metadata, ...existingMetadata } }
    : {};

  const recordedPrice = parseDecimalMetadata(
    typeof existingMetadata.creditPriceUsd === 'string'
      ? existingMetadata.creditPriceUsd
      : undefined,
  );
  const recordedAmount = parseDecimalMetadata(
    typeof existingMetadata.creditAmount === 'string'
      ? existingMetadata.creditAmount
      : undefined,
  );
  const initiationPrice = recordedPrice?.greaterThan(0)
    ? recordedPrice
    : metadata.canopyCreditPricePerCreditUsd;
  const initiationAmount = recordedAmount?.greaterThan(0)
    ? recordedAmount
    : metadata.canopyCreditAmount;

  const logChargeRecorded = (transition: { count: number }): void => {
    logSafely(() =>
      log.info('billing.charge.recorded', {
        paymentIntentId: pi.id,
        billingAccountId: account.id,
        userId: account.userId,
        organizationId: account.organizationId,
        chargeKind: createData.kind,
        productKey: createData.productKey ?? null,
        billingSubscriptionId: createData.billingSubscriptionId ?? null,
        seatCount: createData.seatCount ?? null,
        status: chargeStatus,
        statusApplied: transition.count > 0,
        previousStatus: priorCharge?.status ?? null,
        amountUsd: createData.amountUsd.toString(),
        currency: createData.currency,
        ...(chargeStatus === 'FAILED' ? { failureMessage } : {}),
      }),
    );
  };

  if (chargeStatus === 'SUCCEEDED') {
    await prisma.billingCharge.upsert({
      where: { stripePaymentIntentId: pi.id },
      create: createData,
      update: snapshotUpdate,
    });
    const transition = await prisma.billingCharge.updateMany({
      where: {
        stripePaymentIntentId: pi.id,
        status: { not: 'REFUNDED' },
      },
      data: { status: 'SUCCEEDED', failureMessage: null },
    });
    logChargeRecorded(transition);

    if (metadata.canopyChargeKind === BillingChargeKind.CREDIT_TOP_UP) {
      const transactionType: CanopyCreditTransactionType =
        metadata.canopyCreditTransactionType ?? 'PURCHASE';
      const owner = ownerFromBillingAccount(account);
      const creditBaseUsd = metadata.canopyCreditBaseUsd ?? amountUsd;
      let amountCredits: Prisma.Decimal;
      let grantPriceUsd = initiationPrice ?? null;
      if (initiationAmount != null && initiationAmount.greaterThan(0)) {
        amountCredits = initiationAmount;
      } else {
        const pricePerCredit =
          initiationPrice != null && initiationPrice.greaterThan(0)
            ? initiationPrice
            : new Prisma.Decimal(
                String(await resolveOwnerCreditPriceUsd(owner)),
              );
        grantPriceUsd = pricePerCredit;
        amountCredits = creditsFromUsdAtPrice(creditBaseUsd, pricePerCredit);
      }
      const result = await credit({
        owner,
        amountCredits,
        transactionType,
        stripePaymentIntentId: pi.id,
        reason: 'credit_top_up',
        usdAmount: creditBaseUsd,
        metadata: {
          billingChargeKind: 'CREDIT_TOP_UP',
          creditAmount: amountCredits.toString(),
          ...(initiationPrice != null
            ? {
                creditPriceUsd: initiationPrice.toString(),
              }
            : {}),
        },
      });
      logSafely(() =>
        log.info(
          result.idempotent
            ? 'billing.credit.grant_duplicate'
            : 'billing.credit.granted',
          {
            paymentIntentId: pi.id,
            billingAccountId: account.id,
            userId: account.userId,
            organizationId: account.organizationId,
            transactionType: result.transactionType,
            creditsGranted: result.amountCredits,
            balanceAfterCredits: result.balanceAfterCredits,
            ledgerEntryId: result.externalId,
            creditBaseUsd: creditBaseUsd.toString(),
            creditPriceUsd: grantPriceUsd?.toString() ?? null,
          },
        ),
      );
      await publishCreditPoolEvent(owner, result.balanceAfterCredits, pi.id);

      if (priorCharge?.status !== 'SUCCEEDED') {
        const ownerContext = await resolveBillingEmailOwnerContext(owner, log);
        await safeEnqueueBillingEmail(
          owner,
          transactionType === 'AUTO_TOP_UP'
            ? 'auto-top-up-receipt'
            : 'top-up-receipt',
          {
            amountUsd: amountUsd.toNumber(),
            paymentIntentId: pi.id,
            ownerContext,
          },
        );
      }
    }
    await modelLibrary.recordCardPurchase(account.id, pi, 'webhook');
    return;
  }

  await prisma.billingCharge.upsert({
    where: { stripePaymentIntentId: pi.id },
    create: createData,
    update: snapshotUpdate,
  });
  const transition = await prisma.billingCharge.updateMany({
    where: {
      stripePaymentIntentId: pi.id,
      status: { notIn: [...TERMINAL_CHARGE_STATUSES] },
    },
    data: { status: 'FAILED', failureMessage },
  });
  logChargeRecorded(transition);

  const isPurchaseTopUp =
    metadata.canopyChargeKind === BillingChargeKind.CREDIT_TOP_UP &&
    (metadata.canopyCreditTransactionType ?? 'PURCHASE') === 'PURCHASE';
  if (isPurchaseTopUp && !priorCharge) {
    const owner = ownerFromBillingAccount(account);
    await safeEnqueueBillingEmail(owner, 'top-up-failed', {
      amountUsd: amountUsd.toNumber(),
      paymentIntentId: pi.id,
      reason: failureMessage,
      ownerContext: await resolveBillingEmailOwnerContext(owner, log),
    });
  }
}
