// ---------------------------------------------------------------------------
// Stripe Customer find-or-create (CAN-1026 / T7).
//
// Maps a `BillingAccount` to a Stripe Customer, caching the customer id on the
// account so the mapping is created exactly once. The customer `name` and
// `metadata` carry the owner's external id (uuid) + deploy env so a Stripe
// dashboard record is traceable back to a Canopy user/org without exposing the
// internal numeric id.
//
// SERVER-ONLY: constructs / uses the secret-key Stripe client.
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { type BillingAccount } from '../../../generated/client';

import { BillingServiceError, stripeErrorLogFields } from './billing-errors';
import { billingEnv } from './config';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { getStripeClient } from './stripe';

const log = loggerFor('billing/customer-service');

/** Resolve the owner's external id (uuid), or throw a 404 if it vanished. */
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

/**
 * Return the Stripe customer id for `account`, creating the Stripe Customer on
 * first use and caching its id on the account. Idempotent: a cached
 * `stripeCustomerId` is returned unchanged.
 *
 * Throws `BillingServiceError(503)` when Stripe is unconfigured — routes are
 * flag-gated upstream, so this is a safety net rather than the primary guard.
 */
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

  // Compare-and-swap: only claim the id if the row is still unset. Two
  // concurrent first-time callers can both reach `customers.create`; the
  // conditional `updateMany` lets exactly one win. The loser re-reads the row to
  // adopt the winner's id and best-effort deletes its own now-orphaned Stripe
  // customer so we don't leave a dangling dashboard record. Mirrors the P2002
  // race-recovery pattern in `account-service.ts`.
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

/**
 * Map an existing Stripe Customer to `account` by EMAIL (G12 / CAN-1545) instead
 * of creating one. On-demand external-billing adoption
 * (`external/stripe-identity.ts`) uses this so an ECW account adopts the Stripe
 * identity ECW already created (rather than minting a duplicate customer). Searches Stripe for a customer with the given email and, on a hit,
 * compare-and-swaps the id onto `account.stripeCustomerId` only if still unset —
 * reusing the same conditional `updateMany` idiom as
 * {@link findOrCreateCustomerForAccount}, so a concurrent claim never clobbers a
 * winner. Deliberately NEVER creates a Customer or a SetupIntent.
 *
 * Returns the resolved Stripe customer id (the account's own if already cached,
 * else the matched/claimed one), or `null` when Stripe resolves no customer for
 * the email. Throws `BillingServiceError(503)` when Stripe is unconfigured.
 */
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

  // Escape single quotes so the Stripe search query stays well-formed for the
  // (rare) email containing a quote. Stripe search string literals are
  // single-quoted; a contained quote is backslash-escaped.
  const escapedEmail = email.replace(/'/g, "\\'");
  const search = await stripe.customers.search({
    query: `email:'${escapedEmail}'`,
    limit: 1,
  });
  const matched = search.data[0];
  if (!matched) {
    return null;
  }

  // CAS: only claim the id if the row is still unset, mirroring
  // `findOrCreateCustomerForAccount`. The loser re-reads to adopt the winner's id.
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
