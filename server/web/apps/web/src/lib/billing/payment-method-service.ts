// ---------------------------------------------------------------------------
// Payment-method service (CAN-1026 / T7).
//
// The Stripe-facing "add a card" flow:
//   createSetupIntent   → ensure account + customer, mint a SetupIntent whose
//                         client_secret the browser confirms with card details.
//   confirmPaymentMethod → attach the confirmed PM, make it the customer's
//                         default, cache its display fields on the account, and
//                         detach any prior default. Saving a card never creates
//                         a subscription; the card funds AI credit purchases.
//                         This routine is shared by the confirm routes and the
//                         webhook.
//
// SERVER-ONLY: uses the secret-key Stripe client.
// ---------------------------------------------------------------------------

import type Stripe from 'stripe';

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { findOrCreateBillingAccount } from './account-service';
import { makeSafeEnqueueBillingEmail } from './billing-email-recipients';
import { BillingServiceError, stripeErrorLogFields } from './billing-errors';
import { findOrCreateCustomerForAccount } from './customer-service';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { getStripeClient } from './stripe';

/** Cached card display fields returned to the caller after a confirm. */
export interface PaymentMethodSummary {
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

/** Confirm accepts either a SetupIntent id or a raw payment-method id. */
export type ConfirmPaymentMethodInput =
  | { setupIntentId: string }
  | { paymentMethodId: string };

const log = loggerFor('billing/payment-method-service');

// Best-effort billing-email enqueue shared across every billing service; a
// notification failure never fails the payment-method mutation. For an org owner
// this resolves ALL OWNER/ADMINs, satisfying multi-admin awareness. See
// `makeSafeEnqueueBillingEmail`.
const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

function requireStripe(): Stripe {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new BillingServiceError(503, 'Billing not configured');
  }
  return stripe;
}

/**
 * Create a SetupIntent for the owner's Stripe customer.
 *
 * When a per-request `idempotencyKey` is supplied (callers thread a unique key
 * per new "add a card" attempt and the same key on a genuine retry), it becomes
 * the Stripe idempotency discriminator, so each distinct request mints a fresh
 * SetupIntent while retries dedupe. This avoids replaying an
 * already-succeeded SetupIntent within Stripe's 24h idempotency window, which
 * would otherwise fail the browser's `confirmCardSetup` with
 * `setup_intent_unexpected_state`.
 *
 * When no key is supplied the idempotency key is stable per logical "add a card"
 * attempt — keyed on the account plus the current default PM state — so a
 * double-submit before confirming dedupes to one SetupIntent, while a later
 * replace (after a card has been set) mints a fresh one.
 */
export async function createSetupIntent(
  owner: LedgerOwner,
  idempotencyKey?: string,
): Promise<{ clientSecret: string }> {
  const stripe = requireStripe();
  const account = await findOrCreateBillingAccount(owner);
  const customer = await findOrCreateCustomerForAccount(account, owner);

  const attemptDiscriminator =
    idempotencyKey?.trim() || account.defaultPaymentMethodId || 'new';
  const setupIntent = await stripe.setupIntents.create(
    {
      customer,
      usage: 'off_session',
      payment_method_types: ['card'],
    },
    { idempotencyKey: `bill_setup_${account.id}_${attemptDiscriminator}` },
  );

  if (!setupIntent.client_secret) {
    throw new BillingServiceError(502, 'SetupIntent has no client secret');
  }
  return { clientSecret: setupIntent.client_secret };
}

/**
 * Resolve the payment-method id from either input form.
 *
 * For the SetupIntent form we verify the intent actually `succeeded` and that it
 * belongs to THIS account's Stripe customer before trusting its payment method.
 * Cross-tenant reuse already fails closed at `paymentMethods.attach` (Stripe
 * rejects a PM bound to another customer), but confirming against a
 * not-yet-succeeded intent (e.g. `requires_action`) could otherwise attach and
 * default an unverified card — so we assert both up front and fail fast.
 */
async function resolvePaymentMethodId(
  stripe: Stripe,
  input: ConfirmPaymentMethodInput,
  customer: string,
): Promise<string> {
  if ('paymentMethodId' in input) {
    return input.paymentMethodId;
  }
  const setupIntent = await stripe.setupIntents.retrieve(input.setupIntentId);
  if (setupIntent.status !== 'succeeded') {
    throw new BillingServiceError(422, 'SetupIntent is not confirmed');
  }
  const setupIntentCustomer =
    typeof setupIntent.customer === 'string'
      ? setupIntent.customer
      : (setupIntent.customer?.id ?? null);
  if (setupIntentCustomer !== customer) {
    throw new BillingServiceError(
      403,
      'SetupIntent does not belong to this account',
    );
  }
  const pm = setupIntent.payment_method;
  const paymentMethodId = typeof pm === 'string' ? pm : (pm?.id ?? null);
  if (!paymentMethodId) {
    throw new BillingServiceError(
      422,
      'SetupIntent has no attached payment method',
    );
  }
  return paymentMethodId;
}

/**
 * True when a Stripe attach failed specifically because the payment method is
 * already attached to a customer. Duck-typed like {@link isStripeResourceMissing}
 * so we never depend on the runtime Stripe error classes (the type-only import).
 */
function isPaymentMethodAlreadyAttached(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if ('code' in error && error.code === 'payment_method_already_attached') {
    return true;
  }
  // Fallback: some responses omit the machine `code` but carry the canonical
  // message ("...has already been attached to a customer.").
  return (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.includes('already been attached to a customer')
  );
}

/** The owner's lowercased email, or `null` when it cannot be resolved. */
async function resolveOwnerEmail(owner: LedgerOwner): Promise<string | null> {
  if (!isUserOwner(owner)) {
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { id: owner.userId },
    select: { email: true },
  });
  return user ? user.email.trim().toLowerCase() : null;
}

/**
 * Recover from a `paymentMethods.attach` that failed because the PM is already
 * bound to a DIFFERENT Stripe customer — the duplicate-customer split-brain a
 * not-yet-migrated ECW user hits when this account minted its own customer before
 * the ECW customer could be adopted. Adopts the PM's real customer onto the
 * account, but ONLY after verifying it belongs to this user by email, then
 * returns the PM plus the adopted customer id so confirm can proceed against the
 * correct customer.
 *
 * A non-conflict error is rethrown unchanged (the caller's boundary logs it). A
 * conflict we cannot safely adopt (no customer on the PM, or an email mismatch)
 * becomes a typed `BillingServiceError(409)` so the caller sees a real status the
 * client can act on instead of an opaque 500.
 *
 * The orphaned minted customer is intentionally LEFT in Stripe: it carries no
 * cards or charges and is harmless. The reconciliation is logged (by internal
 * account id only — never raw `pm_`/`cus_` values); a future cleanup job finds
 * orphans by scanning Stripe, not by scraping logs.
 */
async function adoptPaymentMethodCustomerOnAttachConflict(
  stripe: Stripe,
  owner: LedgerOwner,
  billingAccountId: number,
  paymentMethodId: string,
  attemptedCustomerId: string,
  error: unknown,
): Promise<{ paymentMethod: Stripe.PaymentMethod; customerId: string }> {
  if (!isPaymentMethodAlreadyAttached(error)) {
    throw error;
  }

  const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
  const existingCustomerId =
    typeof paymentMethod.customer === 'string'
      ? paymentMethod.customer
      : (paymentMethod.customer?.id ?? null);

  if (!existingCustomerId) {
    throw new BillingServiceError(
      409,
      'Payment method is attached to another customer',
    );
  }
  if (existingCustomerId === attemptedCustomerId) {
    // Same-customer attach is normally idempotent; if we still landed here the PM
    // is already on the intended customer, so just use it.
    return { paymentMethod, customerId: existingCustomerId };
  }

  // Verify the PM's customer actually belongs to THIS user before re-pointing the
  // account onto it, so a mis-supplied PM can never adopt an unrelated customer.
  const ownerEmail = await resolveOwnerEmail(owner);
  const customerRecord = await stripe.customers.retrieve(existingCustomerId);
  const customerEmail = customerRecord.deleted ? null : customerRecord.email;
  if (
    ownerEmail === null ||
    customerEmail === null ||
    customerEmail.trim().toLowerCase() !== ownerEmail
  ) {
    // Never log raw `pm_`/`cus_` values (consistent with the rest of this
    // service); the internal account id plus the boolean email signals are
    // enough to diagnose the mismatch.
    log.warn(
      'Refusing to adopt PM customer after attach conflict: email mismatch',
      {
        billingAccountId,
        hasOwnerEmail: ownerEmail !== null,
        hasCustomerEmail: customerEmail !== null,
      },
    );
    throw new BillingServiceError(
      409,
      'Payment method belongs to a different account',
    );
  }

  // Adopt the PM's customer onto the account (overwrite unconditionally: we just
  // proved this customer owns the user's card and matches their email).
  await prisma.billingAccount.update({
    where: { id: billingAccountId },
    data: { stripeCustomerId: existingCustomerId },
  });
  // Log by internal account id only — never the raw `pm_`/`cus_` values. An
  // operator can recover both customers via the account's email in Stripe.
  log.info('Adopted payment method customer after attach conflict', {
    billingAccountId,
  });

  return { paymentMethod, customerId: existingCustomerId };
}

/**
 * Attach the confirmed payment method, make it the customer's default, cache its
 * display fields, and replace any prior default. Saving a card never creates a
 * subscription, for a personal or an organization owner.
 *
 * The Stripe detach of a replaced default is a network call and runs AFTER the
 * card cache write, so the new default is durably persisted before the old one
 * is torn down (never leaving the account without a default).
 */
export async function confirmPaymentMethod(
  owner: LedgerOwner,
  input: ConfirmPaymentMethodInput,
): Promise<PaymentMethodSummary> {
  const stripe = requireStripe();
  const account = await findOrCreateBillingAccount(owner);
  let customer = await findOrCreateCustomerForAccount(account, owner);

  const paymentMethodId = await resolvePaymentMethodId(stripe, input, customer);

  let attached: Stripe.PaymentMethod;
  try {
    attached = await stripe.paymentMethods.attach(paymentMethodId, {
      customer,
    });
  } catch (error) {
    // The PM is already attached to a DIFFERENT Stripe customer — the
    // duplicate-customer split-brain a not-yet-migrated ECW user hits when this
    // account minted its own customer before the ECW customer could be adopted.
    // Adopt the PM's real (email-verified) customer onto the account and continue
    // against it; any other/unsafe case surfaces a typed error, never a raw 500.
    const reconciled = await adoptPaymentMethodCustomerOnAttachConflict(
      stripe,
      owner,
      account.id,
      paymentMethodId,
      customer,
      error,
    );
    attached = reconciled.paymentMethod;
    customer = reconciled.customerId;
  }
  await stripe.customers.update(customer, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });

  const card = attached.card ?? null;
  const summary: PaymentMethodSummary = {
    brand: card?.brand ?? null,
    last4: card?.last4 ?? null,
    expMonth: card?.exp_month ?? null,
    expYear: card?.exp_year ?? null,
  };

  const previousDefault = account.defaultPaymentMethodId;

  await prisma.billingAccount.update({
    where: { id: account.id },
    data: {
      defaultPaymentMethodId: paymentMethodId,
      cardBrand: summary.brand,
      cardLast4: summary.last4,
      cardExpMonth: summary.expMonth,
      cardExpYear: summary.expYear,
    },
  });

  if (previousDefault && previousDefault !== paymentMethodId) {
    // Best-effort cleanup: the new default is already durably committed above, so a detach failure must NOT fail the request (the caller
    // would see an error for an operation that actually succeeded). Log and
    // swallow — a stale detached PM is harmless and self-heals on the next
    // replace.
    try {
      await stripe.paymentMethods.detach(previousDefault);
    } catch (error) {
      log.warn('Failed to detach previous default payment method', {
        billingAccountId: account.id,
        previousDefault,
        error,
        ...stripeErrorLogFields(error),
      });
    }
  }

  return summary;
}

/**
 * Remove the account's default payment method: unset it as the Stripe customer's
 * default, detach it, and null out the cached card display fields. Idempotent —
 * a no-op (beyond clearing the cache) when no card is on file, and tolerant of
 * an already-gone PM/customer (`resource_missing`) so a repeated or raced delete
 * still converges to "no card". Transient Stripe errors are rethrown so the
 * route surfaces a 5xx instead of wiping the cache on a blip.
 */
export async function removePaymentMethod(owner: LedgerOwner): Promise<void> {
  const stripe = requireStripe();
  const account = await findOrCreateBillingAccount(owner);
  const paymentMethodId = account.defaultPaymentMethodId;

  if (paymentMethodId) {
    const customer = await findOrCreateCustomerForAccount(account, owner);
    // Unset the customer default first so nothing targets the PM we are about to
    // detach, then detach it.
    try {
      await stripe.customers.update(customer, {
        invoice_settings: { default_payment_method: '' },
      });
    } catch (error) {
      if (!isStripeResourceMissing(error)) {
        throw error;
      }
    }
    let detached = false;
    try {
      await stripe.paymentMethods.detach(paymentMethodId);
      detached = true;
    } catch (error) {
      if (!isStripeResourceMissing(error)) {
        throw error;
      }
      // `resource_missing` → the PM was already detached (a repeat/raced
      // removal). Nothing was removed this call, so leave `detached` false.
    }
    // Only notify when this call actually detached a live PM (all org
    // OWNER/ADMINs for an org owner). A repeat/raced removal that hit
    // `resource_missing` is a true no-op, including its email, so it never
    // re-sends a "your card was removed" notice for a card that was already
    // gone. The no-card path below sends nothing. Acting-admin identity is not
    // available here (only `owner`), so no actor attribution — see plan.
    if (detached) {
      await safeEnqueueBillingEmail(owner, 'payment-method-removed', {
        paymentMethodId,
        cardBrand: account.cardBrand,
        cardLast4: account.cardLast4,
      });
    }
  }

  await clearDefaultPaymentMethodCache(account.id);
}

/**
 * Reconcile the account's cached default-payment-method fields against Stripe's
 * source of truth. Reads the Stripe customer's
 * `invoice_settings.default_payment_method`: when present, retrieves the PM and
 * writes `defaultPaymentMethodId` + card display fields onto the account; when
 * absent (default detached / never set / deleted customer), nulls them out.
 *
 * This is the webhook-side counterpart to `confirmPaymentMethod`'s inline cache
 * write, shared by the `payment_method.*` and `customer.updated` handlers so an
 * out-of-band default change in Stripe (or a missed confirm callback) still
 * converges the cached card metadata.
 *
 * A default PM that Stripe reports as permanently gone (`resource_missing` — the
 * default was deleted / is out of sync) is treated as an expected reconciliation
 * case: we log it and clear the cached id + card fields rather than throwing, so
 * the webhook returns 200 instead of 500-looping Stripe on an event that can
 * never succeed. A *transient* Stripe error (rate limit / 5xx / connection blip)
 * is deliberately NOT swallowed — it rethrows so the webhook 500s and Stripe
 * retries, rather than wiping a still-valid cached default on a blip.
 */
export async function syncDefaultPaymentMethodCache(
  owner: LedgerOwner,
): Promise<void> {
  const stripe = requireStripe();
  const account = await findOrCreateBillingAccount(owner);
  const customer = await findOrCreateCustomerForAccount(account, owner);

  const customerRecord = await stripe.customers.retrieve(customer);
  const defaultPaymentMethod = customerRecord.deleted
    ? null
    : customerRecord.invoice_settings.default_payment_method;
  const paymentMethodId =
    typeof defaultPaymentMethod === 'string'
      ? defaultPaymentMethod
      : (defaultPaymentMethod?.id ?? null);

  if (!paymentMethodId) {
    await clearDefaultPaymentMethodCache(account.id);
    return;
  }

  const resolved = await resolveDefaultPaymentMethod(
    stripe,
    account.id,
    paymentMethodId,
  );
  if (resolved.status === 'missing') {
    await clearDefaultPaymentMethodCache(account.id);
    return;
  }

  // Retrieve succeeded: keep the (valid) default PM id and cache its card fields.
  // A non-card PM simply yields null card fields — the id is still valid.
  const { card } = resolved;
  await prisma.billingAccount.update({
    where: { id: account.id },
    data: {
      defaultPaymentMethodId: paymentMethodId,
      cardBrand: card?.brand ?? null,
      cardLast4: card?.last4 ?? null,
      cardExpMonth: card?.exp_month ?? null,
      cardExpYear: card?.exp_year ?? null,
    },
  });
}

/**
 * Hydrate a MIGRATED account's cached card metadata from Stripe (G12 /
 * CAN-1545). First reconciles the customer's Stripe *default* payment method via
 * {@link syncDefaultPaymentMethodCache}; if ECW never set a Stripe default PM,
 * falls back to the customer's most-recently-added saved card so a migrated
 * account still shows a card on file for future top-up charges.
 *
 * PRECONDITION: the account must already carry a `stripeCustomerId` (callers
 * invoke this only after {@link resolveStripeCustomerByEmail} resolved one) — this
 * routine never creates a Stripe Customer. If the account has no customer id it
 * is a no-op beyond the sync's own cache clear.
 */
export async function hydrateMigratedCardCache(
  owner: LedgerOwner,
): Promise<void> {
  await syncDefaultPaymentMethodCache(owner);

  const account = await findOrCreateBillingAccount(owner);
  // A Stripe default PM was found and cached — nothing more to do.
  if (account.defaultPaymentMethodId) {
    return;
  }
  const customerId = account.stripeCustomerId;
  if (!customerId) {
    return;
  }

  const stripe = requireStripe();
  const list = await stripe.paymentMethods.list({
    customer: customerId,
    type: 'card',
    limit: 1,
  });
  const paymentMethod = list.data[0];
  if (!paymentMethod) {
    return;
  }
  const card = paymentMethod.card ?? null;
  await prisma.billingAccount.update({
    where: { id: account.id },
    data: {
      defaultPaymentMethodId: paymentMethod.id,
      cardBrand: card?.brand ?? null,
      cardLast4: card?.last4 ?? null,
      cardExpMonth: card?.exp_month ?? null,
      cardExpYear: card?.exp_year ?? null,
    },
  });
}

/** Null out the account's cached default-PM id and card display fields. */
async function clearDefaultPaymentMethodCache(
  billingAccountId: number,
): Promise<void> {
  await prisma.billingAccount.update({
    where: { id: billingAccountId },
    data: {
      defaultPaymentMethodId: null,
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
    },
  });
}

/** Result of resolving a customer's default payment method against Stripe. */
type ResolvedDefaultPaymentMethod =
  | { status: 'missing' }
  | { status: 'resolved'; card: Stripe.PaymentMethod.Card | null };

/** True when a Stripe error signals the object no longer exists. */
function isStripeResourceMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'resource_missing'
  );
}

/**
 * Retrieve the default payment method, distinguishing a permanent
 * `resource_missing` (→ `missing`, caller clears the cache) from a transient
 * Stripe failure (rethrown so the webhook 500s and Stripe retries). A successful
 * retrieve returns `resolved` with the card (possibly `null` for a non-card PM),
 * so the still-valid default id is preserved — see
 * {@link syncDefaultPaymentMethodCache}.
 */
async function resolveDefaultPaymentMethod(
  stripe: Stripe,
  billingAccountId: number,
  paymentMethodId: string,
): Promise<ResolvedDefaultPaymentMethod> {
  try {
    const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
    return { status: 'resolved', card: paymentMethod.card ?? null };
  } catch (error) {
    if (isStripeResourceMissing(error)) {
      log.warn('Clearing default payment method cache: PM no longer exists', {
        billingAccountId,
        paymentMethodId,
        error,
        ...stripeErrorLogFields(error),
      });
      return { status: 'missing' };
    }
    throw error;
  }
}
