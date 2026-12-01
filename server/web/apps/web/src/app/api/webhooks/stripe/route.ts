// ---------------------------------------------------------------------------
// Stripe webhook endpoint (CAN-1033 / T8).
//
// A single unauthenticated, signature-verified webhook that reconciles the
// billing MVP's asynchronous Stripe events onto our own tables. Signature
// verification (via `constructStripeEvent`) is the auth — there is deliberately
// no session / `requireBillingApiEnabled` gate here (that path returns 404).
//
// The raw request body is read as text and passed untouched to
// `constructStripeEvent`: Stripe's signature is computed over the exact bytes,
// so this route must NOT parse/normalize the JSON first.
//
// Stripe always receives a 2xx when we intentionally ignore an event (Stripe
// unconfigured, unhandled type, unresolvable account) to avoid retry storms;
// only genuine processing failures return 500 so Stripe retries.
//
// Deliberately NOT gated on the `canopy-billing-enabled` LaunchDarkly flag: that
// flag gates client-facing billing *surfaces* (e.g. AI credits) and fails closed
// on an LD outage. Applying it here would silently drop signature-verified
// money-movement events during a transient LD outage (return 200 → Stripe never
// retries → the charge ledger permanently misses rows). Once Stripe is
// configured (off-gate below) and the signature verifies, the event is real and
// must be ingested. Signature verification IS the auth for this endpoint.
//
// Local testing:
//   stripe listen --forward-to localhost:3000/api/webhooks/stripe
//   stripe trigger setup_intent.succeeded
//   stripe trigger payment_intent.succeeded
// ---------------------------------------------------------------------------

import type Stripe from 'stripe';

import { logSafely } from '@/lib/billing/billing-log';
import { isStripeConfigured } from '@/lib/billing/config';
import { stripeEventPaymentIntentId } from '@/lib/billing/stripe-event-ids';
import { stripeErrorLogFields } from '@/lib/billing/billing-errors';
import {
  constructStripeEvent,
  handleStripeEvent,
} from '@/lib/billing/webhook-service';
import { loggerFor } from '@/lib/logger';
import { webhookRoute } from '@/lib/observability/api-route';
import { annotateRequestLog } from '@/lib/observability/request-context';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const log = loggerFor('billing/stripe-webhook');

export const POST = webhookRoute(
  'stripe',
  async (request: Request): Promise<Response> => {
    // Off-gate 1: Stripe not configured. 200 so Stripe does not retry.
    if (!isStripeConfigured()) {
      log.info('Ignoring Stripe webhook: billing not configured');
      return new Response(null, { status: 200 });
    }

    const rawBody = await request.text();
    const signature = request.headers.get('stripe-signature');

    let event: Stripe.Event;
    try {
      event = constructStripeEvent(rawBody, signature);
    } catch (error) {
      log.warn('Stripe webhook signature verification failed', {
        error,
        ...stripeErrorLogFields(error),
      });
      return jsonError(400, 'Invalid signature');
    }

    // Tag the wrapper's terminal `webhook.request_*` line so support can find
    // a delivery by event or PaymentIntent id. Guarded: never fails the webhook.
    logSafely(() =>
      annotateRequestLog({
        stripeEventId: event.id,
        stripeEventType: event.type,
        paymentIntentId: stripeEventPaymentIntentId(event),
      }),
    );

    try {
      await handleStripeEvent(event);
    } catch (error) {
      // Unexpected failure — 500 so Stripe retries the event.
      log.error('Stripe webhook handler failed', {
        stripeEventId: event.id,
        type: event.type,
        error,
        ...stripeErrorLogFields(error),
      });
      return jsonError(500, 'Webhook handler failed');
    }

    return new Response(null, { status: 200 });
  },
);
