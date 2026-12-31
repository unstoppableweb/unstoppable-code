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
