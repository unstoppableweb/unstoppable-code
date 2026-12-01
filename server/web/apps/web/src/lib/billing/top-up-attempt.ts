import type Stripe from 'stripe';
import { prisma } from '@/lib/prisma';
import { BillingServiceError } from './billing-errors';
import { isUserOwner, type LedgerOwner } from './ledger-types';

/** Settlement alone does not prove that the webhook's credit write landed. */
export async function hasTopUpCredits(
  owner: LedgerOwner,
  paymentIntentId: string,
): Promise<boolean> {
  const grant = await prisma.aiCreditLedgerEntry.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { userId: true, organizationId: true, amountCredits: true },
  });
  return (
    grant !== null &&
    Number(grant.amountCredits) > 0 &&
    (isUserOwner(owner)
      ? grant.userId === owner.userId && grant.organizationId === null
      : grant.organizationId === owner.organizationId && grant.userId === null)
  );
}

export async function bindTopUpAttempt(
  key: string,
  accountId: number,
  amountUsd: number,
  parameters: Stripe.PaymentIntentCreateParams,
): Promise<{
  parameters: Stripe.PaymentIntentCreateParams;
  paymentIntentId: string | null;
}> {
  const existing = await prisma.billingTopUpAttempt.upsert({
    where: { requestKey: key },
    update: {},
    create: {
      requestKey: key,
      billingAccountId: accountId,
      amountUsd,
      parameters: {
        amount: parameters.amount,
        currency: parameters.currency,
        customer:
          typeof parameters.customer === 'string' ? parameters.customer : null,
        payment_method:
          typeof parameters.payment_method === 'string'
            ? parameters.payment_method
            : null,
        metadata: parameters.metadata ?? {},
      },
    },
  });
  if (
    existing.billingAccountId !== accountId ||
    Number(existing.amountUsd) !== amountUsd
  )
    throw new BillingServiceError(409, 'Payment attempt parameters changed');
  const saved = existing.parameters;
  if (
    !saved ||
    typeof saved !== 'object' ||
    Array.isArray(saved) ||
    typeof saved.amount !== 'number' ||
    saved.currency !== 'usd' ||
    typeof saved.customer !== 'string' ||
    typeof saved.payment_method !== 'string' ||
    !saved.metadata ||
    typeof saved.metadata !== 'object' ||
    Array.isArray(saved.metadata)
  )
    throw new Error('Invalid stored payment attempt');
  const metadata: Stripe.MetadataParam = {};
  for (const [name, value] of Object.entries(saved.metadata)) {
    if (typeof value !== 'string')
      throw new Error('Invalid stored payment metadata');
    metadata[name] = value;
  }
  if (
    metadata.canopyCreditTransactionType !==
      parameters.metadata?.canopyCreditTransactionType ||
    (metadata.canopyUnlockSource ?? '') !==
      (parameters.metadata?.canopyUnlockSource ?? '')
  )
    throw new BillingServiceError(409, 'Payment attempt parameters changed');
  if (
    !existing.stripePaymentIntentId &&
    Date.now() - existing.createdAt.getTime() > 23 * 60 * 60 * 1000
  )
    throw new BillingServiceError(
      409,
      'Payment confirmation is delayed. Check billing history before starting another purchase.',
    );
  // Retry the captured quote/card, even after account configuration changes.
  return {
    paymentIntentId: existing.stripePaymentIntentId,
    parameters: {
      amount: saved.amount,
      currency: 'usd',
      customer: saved.customer,
      payment_method: saved.payment_method,
      metadata,
      confirm: true,
      off_session: false,
      payment_method_types: ['card'],
    },
  };
}
export async function recordTopUpAttemptPayment(
  key: string,
  paymentIntentId: string,
): Promise<void> {
  await prisma.billingTopUpAttempt.update({
    where: { requestKey: key },
    data: { stripePaymentIntentId: paymentIntentId },
  });
}

export async function findTopUpAttemptPayment(
  key: string,
  accountId: number,
  amountUsd: number,
): Promise<string | null> {
  const attempt = await prisma.billingTopUpAttempt.findUnique({
    where: { requestKey: key },
  });
  if (!attempt) return null;
  if (
    attempt.billingAccountId !== accountId ||
    Number(attempt.amountUsd) !== amountUsd
  )
    throw new BillingServiceError(409, 'Payment attempt parameters changed');
  return attempt.stripePaymentIntentId;
}
