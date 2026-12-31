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

type CustomerReference =
  | string
  | Stripe.Customer
  | Stripe.DeletedCustomer
  | null;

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

const RETIRED_CHARGE_KINDS: ReadonlySet<string> = new Set([
  'SUBSCRIPTION_RENEWAL',
  'SEAT_PRORATION',
  'PLAN_CHANGE_PRORATION',
]);

function retiredChargeKind(pi: Stripe.PaymentIntent): string | null {
  const kind = pi.metadata?.canopyChargeKind;
  return kind !== undefined && RETIRED_CHARGE_KINDS.has(kind) ? kind : null;
}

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
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed': {
      await handleStripeRefund(event.data.object);
      return;
    }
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
