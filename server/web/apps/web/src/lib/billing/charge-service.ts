// ---------------------------------------------------------------------------
// Charge writer (CAN-1033 / T8).
//
// The first (and, for the MVP, only) writer of the append-only `BillingCharge`
// ledger. Driven by the Stripe webhook's `payment_intent.succeeded` /
// `payment_intent.payment_failed` events: it resolves the owning account by the
// PaymentIntent's Stripe customer id, reads a documented PI-metadata contract
// that the future charge producers (T12 credit top-ups, the recurring renewal
// processor) conform to, and upserts one charge row idempotently keyed on the
// unique `stripePaymentIntentId`.
//
// Only `CREDIT_TOP_UP` has a side effect here (the credit grant). Every other
// kind — `SUBSCRIPTION_RENEWAL`, `ONE_TIME`, `SEAT_PRORATION` — is a pure ledger
// row, so a new kind needs no grant wiring: add it to `parseChargeKind` and it
// records correctly on both the synchronous call and the webhook redelivery.
//
// SERVER-ONLY: consumes Stripe API objects and writes via Prisma.
// ---------------------------------------------------------------------------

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

// Best-effort billing-email enqueue (resolve recipients → skip when empty →
// swallow+log). Shared across every billing service so the never-throw contract
// can't drift between touchpoints — see `makeSafeEnqueueBillingEmail`.
const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

/**
 * The PI-metadata contract a Canopy charge producer sets on the Stripe
 * `PaymentIntent.metadata` so the webhook can classify and link the resulting
 * `BillingCharge`. Keys are the raw Stripe metadata string keys (Stripe stores
 * metadata as `string`→`string`); the parser below coerces them:
 *
 *   - `canopyChargeKind`            (required) one of the `BillingChargeKind` enum values
 *   - `canopyProductKey`            (optional) `plan:<key>` product identifier
 *   - `canopyBillingSubscriptionId` (optional) internal `BillingSubscription.id` (integer)
 *   - `canopySeatCount`             (optional) integer seat count for per-seat charges
 *   - `canopyPeriodStart`           (optional) unix epoch SECONDS of the billed period start
 *   - `canopyPeriodEnd`             (optional) unix epoch SECONDS of the billed period end
 *   - `canopyCreditTransactionType` (optional) `PURCHASE` | `AUTO_TOP_UP` — which
 *                                   credit row a successful `CREDIT_TOP_UP` charge
 *                                   grants; `null`/absent defaults to `PURCHASE`.
 *   - `canopyCreditBaseUsd`         (optional) base credit value (pre-fee USD) a
 *                                   `CREDIT_TOP_UP` charge grants credits from,
 *                                   decoupled from the fee-inclusive amount
 *                                   charged. `null`/absent falls back to the full
 *                                   charged amount (base == total, no fee).
 *   - `canopyCreditPricePerCreditUsd` (optional) the per-tier SALE price
 *                                   ($/credit) the base USD is converted into
 *                                   credits at (grant/sale rate, NOT the burn
 *                                   rate), captured at charge time. `null`/absent
 *                                   (or non-positive) → the grant re-resolves the
 *                                   owner's current sale price so no charge ever
 *                                   grants at the wrong rate.
 *   - `canopyCreditAmount`          (optional) the EXACT credit count a
 *                                   `CREDIT_TOP_UP` charge grants (CAN-1541
 *                                   external PAYGO). When present and positive it
 *                                   overrides the `canopyCreditBaseUsd` /
 *                                   `canopyCreditPricePerCreditUsd` price
 *                                   inversion — an external caller (ECW) owns its
 *                                   own `{ credits, amountUsd }` price points, so
 *                                   Canopy grants exactly the credits it was told.
 *                                   `null`/absent → the price-inversion grant path
 *                                   (internal manual/auto top-ups, renewals).
 *
 * A PaymentIntent missing/invalid `canopyChargeKind` is intentionally NOT a
 * Canopy-originated charge and is skipped by the webhook.
 */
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

/** Validate a raw metadata string against the `BillingChargeKind` enum. */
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

/** Validate the optional credit-transaction-type metadata value. */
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

/** Parse a base-10 integer metadata value; `null` when absent or non-numeric. */
function parseIntegerMetadata(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse a decimal-USD metadata value into a `Prisma.Decimal`; `null` when absent,
 * blank, non-numeric, or negative. Used for the base credit value carried on a
 * `CREDIT_TOP_UP` PaymentIntent so the grant path never over-grants the fee.
 */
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
  // `Number()` tolerates inputs (e.g. surrounding whitespace) that
  // `Prisma.Decimal` (decimal.js) rejects by throwing. This parser runs on the
  // unguarded Stripe webhook path, where a throw would 500 the request and
  // trigger endless redelivery, so it must never throw — normalize with the
  // trimmed value and defensively swallow any construction error, matching the
  // "return null on anything unparseable" contract of every sibling parser.
  try {
    const decimal = new Prisma.Decimal(trimmed);
    return decimal.isFinite() && decimal.greaterThanOrEqualTo(0)
      ? decimal
      : null;
  } catch {
    return null;
  }
}

/** Parse a unix-epoch-seconds metadata value into a `Date`; `null` if invalid. */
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

/**
 * Parse the Canopy charge contract off a PaymentIntent's metadata. Returns
 * `null` when `canopyChargeKind` is missing or not a valid enum value — the
 * signal that this PaymentIntent is not a Canopy-originated charge.
 */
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

/**
 * Best-effort card display fields for the charge ledger row.
 *
 * A PaymentIntent delivered on a Stripe webhook does NOT expand nested objects,
 * so `pi.latest_charge` almost always arrives as a plain charge id (string)
 * rather than an expanded `Stripe.Charge`. To actually populate the cached
 * `cardBrand` / `cardLast4` fields we retrieve the charge (whose
 * `payment_method_details` Stripe expands by default) when we only have the id.
 * This is purely cosmetic metadata — any Stripe failure or missing charge is
 * swallowed and returns `null`s so it never fails the (primary) ledger write.
 */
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

/** Terminal statuses a `FAILED` event must never regress (see below). */
const TERMINAL_CHARGE_STATUSES: readonly BillingChargeStatus[] = [
  'SUCCEEDED',
  'REFUNDED',
];

/**
 * Resolve the amount (in the currency's minor units) to record for a charge.
 *
 * `amount_received` is only meaningful once money actually moved, and Stripe
 * reports it as `0` on a failed PaymentIntent — so for a FAILED charge we record
 * the *attempted* amount (`pi.amount`) instead of a misleading `$0`.
 */
function chargeAmountMinorUnits(
  pi: Stripe.PaymentIntent,
  status: BillingChargeStatus,
): number {
  return status === 'SUCCEEDED' ? pi.amount_received : pi.amount;
}

/**
 * Record (or reconcile) the `BillingCharge` for a Stripe PaymentIntent.
 *
 * Idempotent: the upsert is keyed on the unique `stripePaymentIntentId`, so
 * at-least-once webhook redelivery is a no-op and a legitimate
 * PENDING→SUCCEEDED/FAILED transition updates `status` / `failureMessage`
 * without violating the unique index.
 *
 * Ordering-safe: Stripe does not guarantee event ordering, and a single
 * PaymentIntent can emit both `payment_intent.payment_failed` (attempt 1) and
 * `payment_intent.succeeded` (retry). A late/duplicate FAILED event therefore
 * must NOT regress an already-terminal (SUCCEEDED/REFUNDED) ledger row — the
 * FAILED transition is applied conditionally below, while SUCCEEDED always wins.
 *
 * Expected skips (unresolvable customer/account, non-Canopy PaymentIntent) log
 * and return — the webhook still replies 200 so Stripe does not retry. Only
 * unexpected failures (e.g. a DB error) throw, bubbling to the route's 500.
 */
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
  // `amountUsd` and the `/ 100` minor-unit conversion assume a 2-decimal USD
  // charge (the billing MVP is USD-only). Warn — rather than silently mis-record
  // — if a non-USD or zero-decimal PaymentIntent ever reaches this writer.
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

  // First-write signal for email dedup. This writer has no natural first-insert
  // marker and is called twice per renewal PI (renewal + webhook) and again on
  // webhook redelivery, so read the prior row's status BEFORE the upsert: the
  // success email fires only when no SUCCEEDED row existed yet, and the failure
  // email only when no row existed at all. Mirrors the `stripePaymentIntentId`
  // idempotency the `credit()` grant already relies on below.
  //
  // Dedup scope — this is a read-before-write, not a locked read: it dedups the
  // SEQUENTIAL twice-per-PI + redelivery calls, which is the only shape Stripe
  // and the renewal path actually produce (Stripe serializes redelivery of a
  // given event). Two GENUINELY CONCURRENT deliveries of the same PI could both
  // observe this pre-transition snapshot and both enqueue. That residual race is
  // accepted and bounded to a duplicate notification: the authoritative
  // money/ledger writes below (`billingCharge.upsert` and the `credit()` grant)
  // stay idempotent on `stripePaymentIntentId` regardless. Closing it fully would
  // need serializable isolation or a row lock here; that is deferred until the
  // real (currently logger-only) email transport lands, when a duplicate send
  // would actually be user-visible.
  const priorCharge = await prisma.billingCharge.findUnique({
    where: { stripePaymentIntentId: pi.id },
    select: { status: true, metadata: true },
  });
  // A charge can already exist when its payment settles. Preserve unrelated
  // audit fields while reconciling the immutable initiation price/quantity;
  // legacy payments with no snapshot leave the metadata column untouched.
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

  // One `billing.charge.recorded` line per write, sourced from this delivery's
  // parsed charge values (the row's create data), not raw Stripe metadata
  // strings; an existing row keeps its first-write values. `status` is the
  // delivered outcome; `statusApplied` is false when the conditional
  // transition below left a terminal row unchanged (late SUCCEEDED on
  // REFUNDED, out-of-order FAILED). `previousStatus` separates a first write
  // (null), a retry after a decline ('FAILED') and a replay ('SUCCEEDED').
  // Guarded: a logging failure never fails the payment path.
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
    // SUCCEEDED wins over an earlier FAILED attempt on the same PaymentIntent,
    // but NOT over a REFUNDED row: `refund-service.ts` now writes REFUNDED, so a
    // late/duplicate `payment_intent.succeeded` must not regress a reconciled
    // reversal back to SUCCEEDED (which would silently re-collect refunded money
    // on every invoice). Same conditional-`updateMany` shape the FAILED path
    // below uses — create on first delivery, transition only from a
    // non-terminal status.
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

    // A successful credit top-up must ALSO grant the credits. The webhook is the
    // single, replay-safe grant path: `credit()` is idempotent on the unique
    // `stripePaymentIntentId`, so at-least-once webhook redelivery grants exactly
    // once. Reusing `pi.id` (the same key the charge row is idempotent on) means
    // the credit dedupes exactly as the charge does. Unexpected `credit()` errors
    // bubble (→ 500 → Stripe retries) — never swallowed, so money is never taken
    // without eventually granting credits.
    if (metadata.canopyChargeKind === BillingChargeKind.CREDIT_TOP_UP) {
      const transactionType: CanopyCreditTransactionType =
        metadata.canopyCreditTransactionType ?? 'PURCHASE';
      const owner = ownerFromBillingAccount(account);
      // Grant the BASE credit value (pre-fee), not the fee-inclusive charged
      // amount. Fall back to `amountUsd` for any in-flight pre-change
      // PaymentIntent that carries no base metadata (base == total, no fee).
      const creditBaseUsd = metadata.canopyCreditBaseUsd ?? amountUsd;
      // Credit amount precedence:
      //   1. An explicit `canopyCreditAmount` (external PAYGO, CAN-1541) is
      //      granted verbatim — the external caller owns its `{ credits,
      //      amountUsd }` price points, so Canopy never re-derives credits from
      //      USD in that case (which would be lossy price-inversion).
      //   2. Otherwise convert base USD → credits at the per-tier SALE price
      //      captured on the PaymentIntent (grant rate, NOT the burn rate). A
      //      missing / non-positive price (legacy or in-flight pre-change PI)
      //      re-resolves the owner's current sale price so no charge ever grants
      //      at the wrong rate.
      let amountCredits: Prisma.Decimal;
      // The per-credit price behind this grant, for the grant log only.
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
        // Stamp the REAL charged base USD so the auto-top-up monthly cap (which
        // sums `usdAmount` off AUTO_TOP_UP rows) stays accurate now that the
        // grant rate differs from the burn rate.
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
      // Logged after `credit()` returns, never inside its retried transaction.
      // A replay returns the original ledger row, so on the duplicate line the
      // credit and balance fields repeat the original grant under the same
      // `ledgerEntryId`; `creditBaseUsd` and `creditPriceUsd` are the values
      // this delivery resolved and can differ if the price was re-resolved.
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
      // Post-commit, push a `credit.pool` signal so an open billing page refetches
      // the new balance/ledger live instead of only on manual refresh. Best-effort
      // and idempotent (event id keyed on `pi.id`): a webhook redelivery re-grants
      // via the idempotent `credit()` above and re-publishes the same event id,
      // which is dropped server-side, so the client is signalled exactly once.
      // Never lets a publish failure fail the webhook (money is already granted).
      await publishCreditPoolEvent(owner, result.balanceAfterCredits, pi.id);

      // Top-up receipt (manual PURCHASE vs automatic AUTO_TOP_UP). Renewal
      // charges are excluded structurally — this block is CREDIT_TOP_UP only.
      // Dedup:
      // enqueue only on the first SUCCEEDED transition so the twice-per-PI +
      // redelivery calls send exactly once.
      if (priorCharge?.status !== 'SUCCEEDED') {
        // Names the account (Personal or the org) and links to its billing
        // page, so an org admin can tell a shared-pool charge from their own.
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

  // FAILED: create the row on first delivery, but never clobber an existing
  // terminal (SUCCEEDED/REFUNDED) row on an out-of-order or duplicate delivery.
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

  // Failed manual top-up notice. CREDIT_TOP_UP PURCHASE only (auto-top-up
  // failures are handled by auto-top-up-service's auto-disable path).
  // Dedup: enqueue only when this FAILED delivery created the row, so
  // out-of-order / duplicate deliveries send once.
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
