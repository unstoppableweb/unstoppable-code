// ---------------------------------------------------------------------------
// Stripe webhook verify + dispatch (CAN-1033 / T8).
//
// The service layer behind the single unauthenticated Stripe webhook route.
// `constructStripeEvent` verifies the signature (the endpoint's only auth) and
// `handleStripeEvent` reconciles the MVP's async events onto our own tables,
// reusing T7's shared logic:
//   - setup_intent.succeeded              → confirmPaymentMethod (raw-PM branch)
//   - payment_method.{attached,detached,automatically_updated} / customer.updated
//                                         → syncDefaultPaymentMethodCache
//   - payment_intent.{succeeded,payment_failed}
//                                         → recordChargeFromPaymentIntent
//                                           (retired subscription kinds: logged,
//                                           then recorded; a failure is a 500)
//   - refund.{created,updated,failed}      → handleStripeRefund
//   - charge.dispute.created               → handleStripeDisputeCreated
//   - charge.dispute.updated               → handleStripeDisputeCreated
//   - charge.dispute.closed                → handleStripeDisputeClosed
//   - charge.dispute.funds_reinstated      → handleStripeDisputeClosed
//
// Expected skips (unresolvable account, unhandled type) log and return so the
// route replies 200 — Stripe must always get a 2xx when we intentionally ignore
// an event, to avoid retry storms. Only unexpected exceptions bubble up so the
// route returns 500 and Stripe retries.
//
// DELIBERATELY UNHANDLED: `charge.refunded`. It is an aggregate duplicate of
// `refund.created` / `refund.updated` — handling both would double count against
// the same charge — so it intentionally falls through to the default branch and
// gets the same log-and-200 treatment as any other unhandled type. The refund
// aggregate is recomputed from `BillingRefund` rows rather than incremented
// (see `refund-service.ts`), so the single-source-per-reversal rule is what keeps
// it correct.
//
// RETIRED CHARGE KINDS. Subscription tiers were removed, so Canopy no longer
// creates `SUBSCRIPTION_RENEWAL`, `SEAT_PRORATION` or `PLAN_CHANGE_PRORATION`
// PaymentIntents. A late `payment_intent.*` for one of them (an attempt started
// by an old pod during rollout) is logged and its charge row is recorded, so a
// later refund or dispute of that charge can reconcile. A recording failure
// (for example a DB error) propagates like any other, so the route returns 500
// and Stripe retries rather than losing the row. Refund and dispute handling
// for historical charges of those kinds is kept.
//
// SERVER-ONLY: uses the secret-key Stripe client and Prisma.
// ---------------------------------------------------------------------------

import type Stripe from 'stripe';

import { loggerFor } from '@/lib/logger';

import {
  findBillingAccountByStripeCustomerId,
  ownerFromBillingAccount,
} from './account-service';
import { BillingServiceError } from './billing-errors';
import { recordChargeFromPaymentIntent } from './charge-service';
import { getStripeConfig } from './config';
import { type LedgerOwner } from './ledger-types';
import {
  confirmPaymentMethod,
  syncDefaultPaymentMethodCache,
} from './payment-method-service';
import {
  handleStripeDisputeClosed,
  handleStripeDisputeCreated,
  handleStripeRefund,
} from './refund-service';
import { getStripeClient } from './stripe';

const log = loggerFor('billing/stripe-webhook');

/** The Stripe customer reference shapes an event object can carry. */
type CustomerReference =
  | string
  | Stripe.Customer
  | Stripe.DeletedCustomer
  | null;

/**
 * Verify the raw request body against the `stripe-signature` header using the
 * configured webhook secret and return the parsed event. Throws on a missing
 * signature, missing config, or a failed signature check — the route maps those
 * to a 400.
 */
export function constructStripeEvent(
  rawBody: string,
  signature: string | null,
): Stripe.Event {
  const stripe = getStripeClient();
  const config = getStripeConfig();
  if (!stripe || !config) {
    throw new BillingServiceError(503, 'Billing not configured');
  }
  if (!signature) {
    throw new BillingServiceError(400, 'Missing Stripe signature');
  }
  return stripe.webhooks.constructEvent(
    rawBody,
    signature,
    config.webhookSecret,
  );
}

function customerIdFromReference(customer: CustomerReference): string | null {
  if (!customer) {
    return null;
  }
  return typeof customer === 'string' ? customer : customer.id;
}

/**
 * Resolve the `LedgerOwner` behind a Stripe customer reference, or `null` when
 * the customer is missing or maps to no known account (an expected skip).
 */
async function resolveOwnerByCustomer(
  customer: CustomerReference,
): Promise<LedgerOwner | null> {
  const customerId = customerIdFromReference(customer);
  if (!customerId) {
    return null;
  }
  const account = await findBillingAccountByStripeCustomerId(customerId);
  if (!account) {
    return null;
  }
  return ownerFromBillingAccount(account);
}

/** Charge kinds whose PaymentIntents Canopy no longer creates. */
const RETIRED_CHARGE_KINDS: ReadonlySet<string> = new Set([
  'SUBSCRIPTION_RENEWAL',
  'SEAT_PRORATION',
  'PLAN_CHANGE_PRORATION',
]);

/** The retired charge kind a PaymentIntent carries, or null. */
function retiredChargeKind(pi: Stripe.PaymentIntent): string | null {
  const kind = pi.metadata?.canopyChargeKind;
  return kind !== undefined && RETIRED_CHARGE_KINDS.has(kind) ? kind : null;
}

/**
 * Record a PaymentIntent outcome. A retired subscription kind is logged first;
 * its charge row is then recorded like any other, and a recording failure
 * propagates so Stripe retries instead of the row being lost.
 */
async function recordPaymentIntent(
  eventType: string,
  pi: Stripe.PaymentIntent,
  status: 'SUCCEEDED' | 'FAILED',
): Promise<void> {
  const retiredKind = retiredChargeKind(pi);
  if (retiredKind !== null) {
    log.warn('Stripe event for a retired subscription charge kind', {
      type: eventType,
      paymentIntentId: pi.id,
      chargeKind: retiredKind,
      status,
    });
  }
  await recordChargeFromPaymentIntent(pi, status);
}

function logAccountSkip(eventType: string): void {
  log.warn('Skipping Stripe event: no billing account for customer', {
    type: eventType,
  });
}

/**
 * Dispatch a verified Stripe event to the matching reconciliation routine. See
 * the module header for the skip / throw contract.
 */
export async function handleStripeEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case 'setup_intent.succeeded': {
      const setupIntent = event.data.object;
      const owner = await resolveOwnerByCustomer(setupIntent.customer);
      if (!owner) {
        logAccountSkip(event.type);
        return;
      }
      const paymentMethod = setupIntent.payment_method;
      const paymentMethodId =
        typeof paymentMethod === 'string'
          ? paymentMethod
          : (paymentMethod?.id ?? null);
      if (!paymentMethodId) {
        log.warn('Skipping setup_intent.succeeded: no payment method', {
          type: event.type,
          setupIntentId: setupIntent.id,
        });
        return;
      }
      // This webhook only reconciles the saved-card cache, so a card that landed
      // on file out-of-band is durably recorded.
      await confirmPaymentMethod(owner, { paymentMethodId });
      return;
    }
    case 'payment_method.attached':
    case 'payment_method.detached':
    case 'payment_method.automatically_updated': {
      const paymentMethod = event.data.object;
      const owner = await resolveOwnerByCustomer(paymentMethod.customer);
      if (!owner) {
        logAccountSkip(event.type);
        return;
      }
      await syncDefaultPaymentMethodCache(owner);
      return;
    }
    case 'customer.updated': {
      const customer = event.data.object;
      const owner = await resolveOwnerByCustomer(customer.id);
      if (!owner) {
        logAccountSkip(event.type);
        return;
      }
      await syncDefaultPaymentMethodCache(owner);
      return;
    }
    case 'payment_intent.succeeded': {
      await recordPaymentIntent(event.type, event.data.object, 'SUCCEEDED');
      return;
    }
    case 'payment_intent.payment_failed': {
      await recordPaymentIntent(event.type, event.data.object, 'FAILED');
      return;
    }
    // One handler for all three: they carry the same Refund object and differ
    // only in the `status` it reports, and the reconciler upserts + recomputes
    // rather than incrementing, so whichever arrives first converges.
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed': {
      await handleStripeRefund(event.data.object);
      return;
    }
    // `updated` shares the `created` handler deliberately. An inquiry that
    // ESCALATES keeps the same Dispute object and only changes status
    // (`warning_needs_response` → `needs_response`), emitted as
    // `charge.dispute.updated`. Since `handleStripeDisputeCreated` now refuses
    // to reconcile `warning_*`, dropping `updated` would mean the escalation —
    // the exact moment the funds are actually withdrawn — is never reconciled.
    // The handler gates on status and the reconciler upserts + recomputes, so
    // routing both here is idempotent.
    case 'charge.dispute.created':
    case 'charge.dispute.updated': {
      await handleStripeDisputeCreated(event.data.object);
      return;
    }
    case 'charge.dispute.closed':
    case 'charge.dispute.funds_reinstated': {
      await handleStripeDisputeClosed(event.data.object, {
        verifyCurrent: true,
      });
      return;
    }
    default:
      log.info('Ignoring unhandled Stripe event', { type: event.type });
      return;
  }
}
