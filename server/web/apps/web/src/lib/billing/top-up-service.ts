import type Stripe from 'stripe';
import { safeErrorMeta } from '@canopy/backend-logging';
import {
  isBillingRequestId,
  isModelLibraryUnlockSource,
  type ModelLibraryUnlockSource,
  type BillingTopUpResponse,
} from '@canopy/protocol';
import {
  bindTopUpAttempt,
  recordTopUpAttemptPayment,
  findTopUpAttemptPayment,
  hasTopUpCredits,
} from './top-up-attempt';
import { modelLibrary } from '@/hosted/registry';

import { loggerFor } from '@/lib/logger';

import { Prisma } from '../../../generated/client';

import { findOrCreateBillingAccount } from './account-service';
import {
  BillingServiceError,
  asStripeErrorShape,
  stripeErrorLogFields,
} from './billing-errors';
import {
  AI_CREDIT_TOP_UP_MAX_USD,
  AI_CREDIT_TOP_UP_MIN_USD,
  computeTopUpChargeBreakdown,
  getAiCreditTopUpFeePercent,
} from './catalog';
import { findOrCreateCustomerForAccount } from './customer-service';
import { resolveOwnerCreditPriceUsd } from './entitlements';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { getStripeClient } from './stripe';
import { creditsFromUsdAtPrice, LEDGER_CREDIT_SCALE } from './credit-sale-math';

const log = loggerFor('billing/top-up-service');

export type TopUpTransactionType = 'PURCHASE' | 'AUTO_TOP_UP';

export type AutoTopUpAttemptBoundary =
  | {
      kind: 'missing-card';
      accountId: number;
      owner: LedgerOwner;
      amountUsd: number;
      paymentMethodId: null;
      customerId: null;
    }
  | {
      kind: 'provider-call';
      accountId: number;
      owner: LedgerOwner;
      amountUsd: number;
      paymentMethodId: string;
      customerId: string;
    };

export interface AutoTopUpAttemptObserver {
  onAttemptBoundary(boundary: AutoTopUpAttemptBoundary): Promise<void> | void;
  onProviderFailure?(failure: {
    paymentIntentId: string | null;
  }): Promise<void> | void;
}

export interface ChargeTopUpInput {
  owner: LedgerOwner;
  amountUsd: number;
  transactionType: TopUpTransactionType;
  credits?: number;
  skipFee?: boolean;
  idempotencyKey?: string;
  unlockSource?: ModelLibraryUnlockSource;
  interactive?: boolean;
  autoTopUpAttemptObserver?: AutoTopUpAttemptObserver;
}

export type ChargeTopUpResult = BillingTopUpResponse;

export const NO_SAVED_CARD_MESSAGE = 'no_saved_card';

export function usdToMinorUnits(amountUsd: number): number {
  return new Prisma.Decimal(amountUsd).times(100).toDecimalPlaces(0).toNumber();
}

export function assertValidTopUpAmountUsd(amountUsd: unknown): number {
  if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd)) {
    throw new BillingServiceError(400, 'amountUsd must be a finite number');
  }
  if (amountUsd <= 0) {
    throw new BillingServiceError(400, 'amountUsd must be greater than 0');
  }
  const decimal = new Prisma.Decimal(amountUsd);
  if (decimal.decimalPlaces() > 2) {
    throw new BillingServiceError(
      400,
      'amountUsd must have at most 2 decimal places',
    );
  }
  if (amountUsd < AI_CREDIT_TOP_UP_MIN_USD) {
    throw new BillingServiceError(
      400,
      `amountUsd must be at least ${AI_CREDIT_TOP_UP_MIN_USD}`,
    );
  }
  if (amountUsd > AI_CREDIT_TOP_UP_MAX_USD) {
    throw new BillingServiceError(
      400,
      `amountUsd must be at most ${AI_CREDIT_TOP_UP_MAX_USD}`,
    );
  }
  return amountUsd;
}

function ownerKey(owner: LedgerOwner): string {
  return isUserOwner(owner)
    ? `user:${owner.userId}`
    : `org:${owner.organizationId}`;
}

function buildIdempotencyKey(
  owner: LedgerOwner,
  amountUsd: number,
  transactionType: TopUpTransactionType,
  explicitIdempotencyKey?: string,
): string {
  const explicit = explicitIdempotencyKey?.trim();
  if (explicit) {
    return `topup:${transactionType}:${ownerKey(owner)}:ext:${explicit}`;
  }
  const bucket = Math.floor(Date.now() / 60_000);
  return `topup:${transactionType}:${ownerKey(owner)}:${amountUsd}:${bucket}`;
}

async function notifyAttemptBoundary(
  observer: AutoTopUpAttemptObserver | undefined,
  boundary: AutoTopUpAttemptBoundary,
): Promise<void> {
  if (observer === undefined) return;
  try {
    await observer.onAttemptBoundary(boundary);
  } catch (error) {
    log.warn('Auto-top-up attempt observer failed', {
      owner: ownerKey(boundary.owner),
      billingAccountId: boundary.accountId,
      observerStatus: boundary.kind,
      ...safeErrorMeta(error),
    });
  }
}

async function notifyProviderFailure(
  observer: AutoTopUpAttemptObserver | undefined,
  error: unknown,
): Promise<void> {
  if (observer?.onProviderFailure === undefined) return;
  try {
    await observer.onProviderFailure({
      paymentIntentId: asStripeErrorShape(error)?.paymentIntentId ?? null,
    });
  } catch (observerError) {
    log.warn('Auto-top-up failure observer failed', {
      observerStatus: 'provider-failure',
      ...safeErrorMeta(observerError),
    });
  }
}

export const IDEMPOTENCY_CONFLICT_MESSAGE =
  'A conflicting top-up request was already received; retry in a moment.';

function throwForStripeError(error: unknown): never {
  const shape = asStripeErrorShape(error);
  if (shape?.type === 'StripeCardError') {
    throw new BillingServiceError(
      402,
      shape.message ?? 'Your card was declined',
    );
  }
  if (shape?.type === 'StripeIdempotencyError') {
    throw new BillingServiceError(409, IDEMPOTENCY_CONFLICT_MESSAGE);
  }
  throw error instanceof Error ? error : new Error(String(error));
}

export async function chargeTopUp(
  input: ChargeTopUpInput,
): Promise<ChargeTopUpResult> {
  const {
    owner,
    amountUsd,
    transactionType,
    credits,
    skipFee,
    idempotencyKey,
    autoTopUpAttemptObserver,
  } = input;

  if (!input.skipFee) assertValidTopUpAmountUsd(input.amountUsd);
  if (
    input.unlockSource !== undefined &&
    !isModelLibraryUnlockSource(input.unlockSource)
  )
    throw new BillingServiceError(400, 'Invalid unlock source');
  if (
    input.interactive &&
    input.idempotencyKey !== undefined &&
    !isBillingRequestId(input.idempotencyKey)
  )
    throw new BillingServiceError(400, 'Invalid payment request identifier');
  const stripe = getStripeClient();
  if (!stripe) {
    throw new BillingServiceError(503, 'Billing not configured');
  }

  const account = await findOrCreateBillingAccount(owner);
  const attemptKey =
    input.interactive && idempotencyKey
      ? `topup:interactive:${idempotencyKey}`
      : buildIdempotencyKey(owner, amountUsd, transactionType, idempotencyKey);
  if (input.interactive && idempotencyKey) {
    const paymentId = await findTopUpAttemptPayment(
      attemptKey,
      account.id,
      amountUsd,
    );
    if (paymentId) {
      const pi = await stripe.paymentIntents.retrieve(paymentId);
      const customer =
        typeof pi.customer === 'string' ? pi.customer : pi.customer?.id;
      if (customer !== account.stripeCustomerId)
        throw new BillingServiceError(403, 'Payment owner mismatch');
      await recordSynchronousLibraryPurchase(account.id, pi);
      return {
        paymentIntentId: pi.id,
        status: pi.status,
        billingAccountId: account.externalId,
        totalChargeUsd: pi.amount / 100,
        creditsAvailable:
          pi.status === 'succeeded' && (await hasTopUpCredits(owner, pi.id)),
        ...(pi.client_secret &&
        (pi.status === 'requires_action' ||
          pi.status === 'requires_confirmation')
          ? { clientSecret: pi.client_secret }
          : {}),
      };
    }
  }
  if (account.defaultPaymentMethodId == null) {
    await notifyAttemptBoundary(autoTopUpAttemptObserver, {
      kind: 'missing-card',
      accountId: account.id,
      owner,
      amountUsd,
      paymentMethodId: null,
      customerId: null,
    });
    throw new BillingServiceError(409, NO_SAVED_CARD_MESSAGE);
  }

  const customerId = await findOrCreateCustomerForAccount(account, owner);

  const baseCents = usdToMinorUnits(amountUsd);
  const feePercent = skipFee ? 0 : getAiCreditTopUpFeePercent();
  const breakdown = computeTopUpChargeBreakdown(baseCents, feePercent);

  const pricePerCredit = await resolveOwnerCreditPriceUsd(owner);
  const hasExplicitCredits =
    typeof credits === 'number' && Number.isFinite(credits) && credits > 0;
  if (
    hasExplicitCredits &&
    new Prisma.Decimal(String(credits)).decimalPlaces() > LEDGER_CREDIT_SCALE
  ) {
    throw new BillingServiceError(
      400,
      `Credit amount must use at most ${LEDGER_CREDIT_SCALE} decimal places`,
    );
  }
  const priceSnapshot = hasExplicitCredits
    ? new Prisma.Decimal(String(amountUsd))
        .dividedBy(String(credits))
        .toString()
    : String(pricePerCredit);

  const creditAmountSnapshot = hasExplicitCredits
    ? String(credits)
    : creditsFromUsdAtPrice(
        new Prisma.Decimal(String(amountUsd)),
        new Prisma.Decimal(String(pricePerCredit)),
      )
        .toDecimalPlaces(LEDGER_CREDIT_SCALE)
        .toString();
  if (new Prisma.Decimal(creditAmountSnapshot).lte(0)) {
    throw new BillingServiceError(
      400,
      'Top-up amount is too small for the configured credit price',
    );
  }

  if (new Prisma.Decimal(creditAmountSnapshot).gt('999999.999999')) {
    throw new BillingServiceError(
      400,
      'Credit amount exceeds the supported ledger range',
    );
  }

  const metadata: Stripe.MetadataParam = {
    ...(input.unlockSource ? { canopyUnlockSource: input.unlockSource } : {}),
    canopyChargeKind: 'CREDIT_TOP_UP',
    canopyCreditTransactionType: transactionType,
    canopyCreditBaseUsd: String(amountUsd),
    canopyCreditPricePerCreditUsd: priceSnapshot,
    canopyCreditAmount: creditAmountSnapshot,
  };

  await notifyAttemptBoundary(autoTopUpAttemptObserver, {
    kind: 'provider-call',
    accountId: account.id,
    owner,
    amountUsd,
    paymentMethodId: account.defaultPaymentMethodId,
    customerId,
  });

  const parameters: Stripe.PaymentIntentCreateParams = {
    amount: breakdown.totalCents,
    currency: 'usd',
    customer: customerId,
    payment_method: account.defaultPaymentMethodId,
    ...(input.interactive
      ? { off_session: false, payment_method_types: ['card'] }
      : { off_session: true }),
    confirm: true,
    metadata,
  };
  const attempt =
    input.interactive && idempotencyKey
      ? await bindTopUpAttempt(attemptKey, account.id, amountUsd, parameters)
      : null;
  try {
    const paymentIntent = attempt?.paymentIntentId
      ? await stripe.paymentIntents.retrieve(attempt.paymentIntentId)
      : await stripe.paymentIntents.create(attempt?.parameters ?? parameters, {
          idempotencyKey: attemptKey,
        });
    if (attempt) await recordTopUpAttemptPayment(attemptKey, paymentIntent.id);
    await recordSynchronousLibraryPurchase(account.id, paymentIntent);
    return {
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status,
      billingAccountId: account.externalId,
      totalChargeUsd: paymentIntent.amount / 100,
      ...(input.interactive
        ? {
            creditsAvailable:
              paymentIntent.status === 'succeeded' &&
              (await hasTopUpCredits(owner, paymentIntent.id)),
          }
        : {}),
      ...(input.interactive &&
      (paymentIntent.status === 'requires_action' ||
        paymentIntent.status === 'requires_confirmation') &&
      paymentIntent.client_secret
        ? { clientSecret: paymentIntent.client_secret }
        : {}),
    };
  } catch (error) {
    const shape = asStripeErrorShape(error);
    if (
      input.interactive &&
      shape?.code === 'authentication_required' &&
      shape.paymentIntentId
    ) {
      if (attempt)
        await recordTopUpAttemptPayment(attemptKey, shape.paymentIntentId);
      const pi = await stripe.paymentIntents.retrieve(shape.paymentIntentId);
      const customer =
        typeof pi.customer === 'string' ? pi.customer : pi.customer?.id;
      if (customer !== customerId)
        throw new BillingServiceError(403, 'Payment owner mismatch');
      if (pi.status === 'requires_action' && pi.client_secret)
        return {
          paymentIntentId: pi.id,
          status: pi.status,
          billingAccountId: account.externalId,
          totalChargeUsd: pi.amount / 100,
          clientSecret: pi.client_secret,
        };
    }
    await notifyProviderFailure(autoTopUpAttemptObserver, error);
    log.warn('Top-up PaymentIntent create failed', {
      owner: ownerKey(owner),
      transactionType,
      error,
      ...stripeErrorLogFields(error),
    });
    return throwForStripeError(error);
  }
}

async function recordSynchronousLibraryPurchase(
  accountId: number,
  pi: Stripe.PaymentIntent,
): Promise<void> {
  try {
    await modelLibrary.recordCardPurchase(accountId, pi, 'top_up_route');
  } catch (error) {
    log.error('Model library qualification pending webhook retry', {
      billingAccountId: accountId,
      paymentIntentId: pi.id,
      error,
    });
  }
}
