// ---------------------------------------------------------------------------
// Billing transactional-email templates + typed enqueue wrapper (CAN-1546 / G7).
//
// Billing is the first consumer of the generic `lib/email/` service. This module
// owns billing's template catalog — one key per notification, each mapped to its
// strongly-typed payload — and a thin wrapper (`enqueueBillingEmail`) that adds
// compile-time enforcement over the generic `enqueueEmail`: an unknown template
// key or a mismatched payload is a type error at the call site, so no billing
// touchpoint can silently forget or misdescribe its email.
//
// The five launch templates are converted to versioned Pub/Sub events by the
// domain-neutral sender in `lib/email/transactional-email.ts`; deferred
// templates continue through the logger-only generic seam below.
//
// SERVER-ONLY.
// ---------------------------------------------------------------------------

import { enqueueEmail, type EmailRecipient } from '../email/email-service';

/**
 * Which account a billing email concerns, so the email can name it (Personal
 * or the organization), explain why the recipient got it, and link to that
 * account's billing page.
 */
export interface BillingEmailOwnerContext {
  ownerType: 'personal' | 'organization';
  /** Org display name; `null` for personal or when the org lookup failed. */
  organizationName: string | null;
  /** Absolute billing page URL; `null` when no app origin is configured. */
  billingUrl: string | null;
}

/** AI credit top-up receipt (manual or automatic). */
export interface TopUpReceiptEmailData {
  amountUsd: number;
  /** Stripe PaymentIntent id; shown as the receipt reference and dedupe key. */
  paymentIntentId: string;
  ownerContext: BillingEmailOwnerContext;
}

/** A failed manual AI credit top-up. */
export interface TopUpFailedEmailData {
  amountUsd: number;
  paymentIntentId: string;
  /** Raw provider reason; the worker renders only a safe mapped phrase. */
  reason: string | null;
  ownerContext: BillingEmailOwnerContext;
}

export interface AutoTopUpDisabledEmailData {
  reason: 'card_declined' | 'no_saved_card';
  /** Optional failed Stripe PaymentIntent diagnostic; never rendered raw. */
  paymentIntentId: string | null;
  /** One UUID per successfully persisted enabled -> disabled transition. */
  transitionId: string;
  ownerContext: BillingEmailOwnerContext;
}

/**
 * Billing template catalog: template key → payload interface.
 *
 * Deferred templates use the generic-template transport branch and are
 * validated again by the worker-owned allowlist before rendering.
 *
 * The subscription templates (`renewal-receipt`, `payment-failed`, `abandoned`,
 * `downgrade-scheduled`, `subscription-cancel-requested`,
 * `subscription-plan-changed`, `subscription-refund-canceled`,
 * `seat-refund-released`) were retired with subscription tiers. The email
 * worker acknowledges and logs any still in flight.
 */
export interface BillingEmailTemplates {
  /** A manual credit top-up purchase succeeded. */
  'top-up-receipt': TopUpReceiptEmailData;
  /** An automatic credit top-up succeeded. */
  'auto-top-up-receipt': TopUpReceiptEmailData;
  /** A manual credit top-up purchase failed. */
  'top-up-failed': TopUpFailedEmailData;
  /** Auto-top-up was automatically disabled after a repeated failure. */
  'auto-top-up-disabled': AutoTopUpDisabledEmailData | { reason: 'chargeback' };
  /** Credits expired for an owner during the expiry sweep (per-owner aggregate). */
  'credits-expired': {
    creditsExpired: number;
    expiryCutoff: string;
  };
  /** One native purchased-credit lot will expire within the next three days. */
  'credits-expiring-soon': {
    /** Stable lot identity used only to derive the generic event id. */
    creditLotExternalId: string;
    creditsRemaining: number;
    expiresAt: string;
  };
  /** A saved payment method was removed from the account. */
  'payment-method-removed': {
    paymentMethodId: string;
    cardBrand: string | null;
    cardLast4: string | null;
  };
  /** A charge was refunded or reversed by a chargeback. */
  'refund-processed': {
    amountUsd: number;
    paymentIntentId: string;
    creditsClawedBack: number | null;
    isDispute: boolean;
  };
  /** A refund landed that Canopy could not fully reconcile automatically. */
  'refund-needs-review': {
    paymentIntentId: string;
    reason: string;
  };
}

/**
 * Enqueue a billing transactional email. Fully type-checked: `template` must be a
 * key of `BillingEmailTemplates` and `data` must match that key's payload.
 *
 * Skips when `to` is empty. Callers already resolve recipients and bail on none,
 * but enforcing the guard here (rather than only documenting it) means a future
 * caller can't accidentally enqueue an empty-recipient email.
 */
export function enqueueBillingEmail<K extends keyof BillingEmailTemplates>(
  template: K,
  to: EmailRecipient[],
  data: BillingEmailTemplates[K],
): void {
  if (to.length === 0) {
    return;
  }
  enqueueEmail({ template, to, data });
}
