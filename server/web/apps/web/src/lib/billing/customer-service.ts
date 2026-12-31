import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { type BillingAccount } from '../../../generated/client';

import { BillingServiceError, stripeErrorLogFields } from './billing-errors';
import { billingEnv } from './config';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { getStripeClient } from './stripe';

const log = loggerFor('billing/customer-service');

async function ownerExternalId(owner: LedgerOwner): Promise<string> {
  const row = isUserOwner(owner)
    ? await prisma.user.findUnique({
        where: { id: owner.userId },
        select: { externalId: true },
      })
    : await prisma.organization.findUnique({
        where: { id: owner.organizationId },
        select: { externalId: true },
      });
  if (!row) {
    throw new BillingServiceError(404, 'Owner not found');
  }
  return row.externalId;
}

export async function findOrCreateCustomerForAccount(
  account: BillingAccount,
  owner: LedgerOwner,
): Promise<string> {
  if (account.stripeCustomerId) {
    return account.stripeCustomerId;
  }

  const stripe = getStripeClient();
  if (!stripe) {
    throw new BillingServiceError(503, 'Billing not configured');
  }

  const externalId = await ownerExternalId(owner);
  const name = isUserOwner(owner)
    ? `canopy-user-${externalId}`
    : `canopy-org-${externalId}`;
  const metadata: Record<string, string> = isUserOwner(owner)
    ? { canopyUserExternalId: externalId, env: billingEnv() }
    : { canopyOrganizationExternalId: externalId, env: billingEnv() };

  const customer = await stripe.customers.create({ name, metadata });

  const claimed = await prisma.billingAccount.updateMany({
    where: { id: account.id, stripeCustomerId: null },
    data: { stripeCustomerId: customer.id },
  });
  if (claimed.count === 0) {
    const winner = await prisma.billingAccount.findUnique({
      where: { id: account.id },
      select: { stripeCustomerId: true },
    });
    if (winner?.stripeCustomerId && winner.stripeCustomerId !== customer.id) {
      try {
        await stripe.customers.del(customer.id);
      } catch (error) {
        log.warn('Failed to delete orphaned Stripe customer after race', {
          billingAccountId: account.id,
          orphanedCustomerId: customer.id,
          error,
          ...stripeErrorLogFields(error),
        });
      }
      return winner.stripeCustomerId;
    }
  }

  return customer.id;
}

export async function resolveStripeCustomerByEmail(
  account: BillingAccount,
  email: string,
): Promise<string | null> {
  if (account.stripeCustomerId) {
    return account.stripeCustomerId;
  }

  const stripe = getStripeClient();
  if (!stripe) {
    throw new BillingServiceError(503, 'Billing not configured');
  }

  const escapedEmail = email.replace(/'/g, "\\'");
  const search = await stripe.customers.search({
    query: `email:'${escapedEmail}'`,
    limit: 1,
  });
  const matched = search.data[0];
  if (!matched) {
    return null;
  }

  const claimed = await prisma.billingAccount.updateMany({
    where: { id: account.id, stripeCustomerId: null },
    data: { stripeCustomerId: matched.id },
  });
  if (claimed.count === 0) {
    const winner = await prisma.billingAccount.findUnique({
      where: { id: account.id },
      select: { stripeCustomerId: true },
    });
    if (winner?.stripeCustomerId) {
      return winner.stripeCustomerId;
    }
  }

  return matched.id;
}
