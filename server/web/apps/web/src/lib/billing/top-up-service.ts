// ---------------------------------------------------------------------------
// AI-credit top-up charge service (CAN-1038 / T12).
//
// The single reusable off-session charge path used by BOTH the manual top-up
// route and the auto-top-up trigger. It creates a confirmed off-session Stripe
// PaymentIntent against the account's saved default payment method with the
// extended `CanopyChargeMetadata` contract (`canopyChargeKind: 'CREDIT_TOP_UP'`
// + `canopyCreditTransactionType`), and stops there: it NEVER grants credits.
// The webhook (`recordChargeFromPaymentIntent` on `payment_intent.succeeded`) is
// the single, idempotent, replay-safe credit-grant path — see charge-service.ts.
//
// SERVER-ONLY: constructs / uses the secret-key Stripe client and reads Prisma.
// ---------------------------------------------------------------------------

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

/** Which credit transaction the resulting webhook grant should record. */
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

/** @internal Narrow observer used only by the automatic top-up transition. */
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
  /**
   * The exact number of credits to grant when the webhook records this charge
   * (CAN-1541). Stamped as the `canopyCreditAmount` PaymentIntent metadata field
   * so `recordChargeFromPaymentIntent` grants precisely this amount instead of
   * inverting `amountUsd` through the per-credit sale price. This honors an
   * external PAYGO caller (ECW) that owns its own `{ credits, amountUsd }` price
   * points. Omitted for the internal manual/auto top-up flows, which keep the
   * price-inversion grant path unchanged.
   */
  credits?: number;
  /**
   * External PAYGO only (CAN-1541): charge the card exactly `amountUsd` with NO
   * Canopy service fee added. ECW owns the price it quoted its customer, so the
   * internal `getAiCreditTopUpFeePercent()` surcharge must not silently inflate
   * the external charge. Omitted/`false` for the internal manual/auto flows,
   * which keep charging `base + fee` (the fee is disclosed in the Canopy UI).
   */
  skipFee?: boolean;
  /**
   * Caller-supplied `Idempotency-Key` (external PAYGO). When present it makes the
   * Stripe idempotency key deterministic per logical request with NO time bucket,
   * so a legitimate S2S retry that crosses the internal 60s bucket boundary
   * dedupes to the same PaymentIntent instead of producing a second real charge.
   * Omitted for internal flows, which keep the coarse time-bucket dedupe.
   */
  idempotencyKey?: string;
  unlockSource?: ModelLibraryUnlockSource;
  /** Interactive payment recovery; automatic purchases retain off-session semantics. */
  interactive?: boolean;
  /** @internal Manual and external callers omit this. */
  autoTopUpAttemptObserver?: AutoTopUpAttemptObserver;
}

export type ChargeTopUpResult = BillingTopUpResponse;

/**
 * The distinct error signal a caller can branch on when the account has no saved
 * card. The manual route maps it to a 409 the UI drives the SetupIntent flow
 * from; the auto-top-up trigger treats it as a non-charge (auto-disable).
 */
export const NO_SAVED_CARD_MESSAGE = 'no_saved_card';

/**
 * Convert a 2-decimal USD amount to Stripe minor units (integer cents) with
 * exact decimal math (no binary-float drift). Callers must pass an amount that
 * has already passed `assertValidTopUpAmountUsd`, so this only rounds away the
 * quantization noise a 2-decimal value cannot actually carry.
 */
export function usdToMinorUnits(amountUsd: number): number {
  return new Prisma.Decimal(amountUsd).times(100).toDecimalPlaces(0).toNumber();
}

/**
 * Validate a caller-supplied top-up amount: finite, strictly positive, within
 * the configured [min, max] bounds, and expressible in 2 decimal places (USD).
 * Throws `BillingServiceError(400)` on any violation.
 */
export function assertValidTopUpAmountUsd(amountUsd: unknown): number {
  if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd)) {
    throw new BillingServiceError(400, 'amountUsd must be a finite number');
  }
  if (amountUsd <= 0) {
    throw new BillingServiceError(400, 'amountUsd must be greater than 0');
  }
  // 2-decimal USD only: reject sub-cent precision that Stripe cannot charge.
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

/** Stable owner key fragment for the deterministic idempotency key. */
function ownerKey(owner: LedgerOwner): string {
  return isUserOwner(owner)
    ? `user:${owner.userId}`
    : `org:${owner.organizationId}`;
}

/**
 * Deterministic Stripe idempotency key so a rapid double-submit (manual route)
 * or a top-up storm (auto trigger firing on several near-simultaneous debits)
 * collapses to a single PaymentIntent within a coarse time bucket. The bucket is
 * a 60s window: two charges of the SAME amount for the SAME owner inside the same
 * minute dedupe; a deliberate second top-up in the next minute is allowed.
 *
 * When the caller supplies an explicit `idempotencyKey` (external PAYGO, where
 * the required `Idempotency-Key` header IS the logical-request identity), the key
 * is derived from it with NO time bucket, so a legitimate S2S retry that crosses
 * the 60s boundary still dedupes to the same PaymentIntent instead of charging
 * the card twice. The caller key already encodes the full request identity
 * (amount + credits), so it does not need to be re-mixed into the key.
 */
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

/**
 * Message for a Stripe idempotency-key collision on the top-up charge. It must
 * NOT equal `NO_SAVED_CARD_MESSAGE`, so the external serializer maps the 409 to
 * `conflict` (not `no_saved_card`).
 */
export const IDEMPOTENCY_CONFLICT_MESSAGE =
  'A conflicting top-up request was already received; retry in a moment.';

/**
 * Map a thrown Stripe error to a typed `BillingServiceError`. A card decline
 * (`StripeCardError`) surfaces as a 402 the caller can present or, for the auto
 * path, use to disable auto-top-up; a `StripeIdempotencyError` (a reused key sent
 * with a divergent body) surfaces as a retryable 409 conflict; anything else
 * bubbles for a 500.
 */
function throwForStripeError(error: unknown): never {
  const shape = asStripeErrorShape(error);
  if (shape?.type === 'StripeCardError') {
    throw new BillingServiceError(
      402,
      shape.message ?? 'Your card was declined',
    );
  }
  // A reused idempotency key sent with a divergent body — e.g. the owner changed
  // their default card or per-credit tier inside the internal 60s time-bucket
  // (same `amountUsd`, same minute), or an external caller reused an
  // `Idempotency-Key` header with different params. Stripe 400s with
  // `idempotency_error`; no charge was made. Surface it as a 409 conflict (the
  // external serializer maps it to `conflict`) so the caller can retry with a
  // fresh key/window, rather than the previous opaque 500.
  // A genuine transport retry (same key, identical body) never reaches here —
  // Stripe replays the original PaymentIntent instead of erroring.
  if (shape?.type === 'StripeIdempotencyError') {
    throw new BillingServiceError(409, IDEMPOTENCY_CONFLICT_MESSAGE);
  }
  throw error instanceof Error ? error : new Error(String(error));
}

/**
 * Charge the owner's saved default card for `amountUsd` off-session and return
 * the resulting PaymentIntent id + status. Does NOT grant credits — the webhook
 * is the single grant path. Throws:
 *   - `BillingServiceError(503)` when Stripe is unconfigured;
 *   - `BillingServiceError(409, 'no_saved_card')` when no default PM is stored;
 *   - `BillingServiceError(402, ...)` on a card decline;
 *   - the raw error (→ 500) on any other Stripe/DB failure.
 */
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

  // Decouple "amount charged" from "credit value granted": the internal flows
  // charge `base + fee` but the webhook grants only the `base` credit value, so
  // the base is carried in metadata and the grant never over-grants the fee.
  // The external PAYGO path passes `skipFee` so the card is charged exactly
  // `amountUsd` — ECW owns the price it quoted and Canopy adds no undisclosed
  // surcharge (CAN-1541).
  const baseCents = usdToMinorUnits(amountUsd);
  const feePercent = skipFee ? 0 : getAiCreditTopUpFeePercent();
  const breakdown = computeTopUpChargeBreakdown(baseCents, feePercent);

  // Capture the owner's per-tier SALE price ($/credit) at charge time so the
  // webhook grant is deterministic and independent of any later plan change.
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
  // External PAYGO owns its quoted base USD/credits pair. Capture that rate,
  // rather than the unrelated Canopy catalog rate, for settlement auditing.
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

  // Both ledger amount and post-write balance use DECIMAL(12,6).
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
    // Base credit value (pre-fee USD) the webhook grants credits from. Absent on
    // any in-flight pre-change PaymentIntent, in which case the grant falls back
    // to the full charged amount (base == total when there was no fee).
    canopyCreditBaseUsd: String(amountUsd),
    // Per-credit SALE price the webhook converts the base USD into credits at
    // (grant/sale rate, NOT the burn rate). Captured now so the grant is fixed
    // even if the owner's plan changes before the webhook lands.
    canopyCreditPricePerCreditUsd: priceSnapshot,
    // Preserve caller-owned PAYGO quotes; computed quantities use the exact
    // precision the ledger can grant, captured before any payment is submitted.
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
    // A settled payment remains successful. The Stripe webhook independently
    // retries evidence/projection/invalidation; clients refresh access separately.
    log.error('Model library qualification pending webhook retry', {
      billingAccountId: accountId,
      paymentIntentId: pi.id,
      error,
    });
  }
}
