import type Stripe from 'stripe';

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { findOrCreateBillingAccount } from './account-service';
import { makeSafeEnqueueBillingEmail } from './billing-email-recipients';
import { BillingServiceError, stripeErrorLogFields } from './billing-errors';
import { findOrCreateCustomerForAccount } from './customer-service';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { getStripeClient } from './stripe';

export interface PaymentMethodSummary {
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

export type ConfirmPaymentMethodInput =
  | { setupIntentId: string }
  | { paymentMethodId: string };

const log = loggerFor('billing/payment-method-service');

const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

function requireStripe(): Stripe {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new BillingServiceError(503, 'Billing not configured');
  }
  return stripe;
}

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

function isPaymentMethodAlreadyAttached(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if ('code' in error && error.code === 'payment_method_already_attached') {
    return true;
  }
  return (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.includes('already been attached to a customer')
  );
}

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
    return { paymentMethod, customerId: existingCustomerId };
  }

  const ownerEmail = await resolveOwnerEmail(owner);
  const customerRecord = await stripe.customers.retrieve(existingCustomerId);
  const customerEmail = customerRecord.deleted ? null : customerRecord.email;
  if (
    ownerEmail === null ||
    customerEmail === null ||
    customerEmail.trim().toLowerCase() !== ownerEmail
  ) {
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

  await prisma.billingAccount.update({
    where: { id: billingAccountId },
    data: { stripeCustomerId: existingCustomerId },
  });
  log.info('Adopted payment method customer after attach conflict', {
    billingAccountId,
  });

  return { paymentMethod, customerId: existingCustomerId };
}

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

export async function removePaymentMethod(owner: LedgerOwner): Promise<void> {
  const stripe = requireStripe();
  const account = await findOrCreateBillingAccount(owner);
  const paymentMethodId = account.defaultPaymentMethodId;

  if (paymentMethodId) {
    const customer = await findOrCreateCustomerForAccount(account, owner);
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
    }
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

export async function hydrateMigratedCardCache(
  owner: LedgerOwner,
): Promise<void> {
  await syncDefaultPaymentMethodCache(owner);

  const account = await findOrCreateBillingAccount(owner);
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

type ResolvedDefaultPaymentMethod =
  | { status: 'missing' }
  | { status: 'resolved'; card: Stripe.PaymentMethod.Card | null };

function isStripeResourceMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'resource_missing'
  );
}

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
