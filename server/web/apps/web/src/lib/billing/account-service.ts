// ---------------------------------------------------------------------------
// Billing account find-or-create (CAN-1026 / T7).
//
// A `BillingAccount` is owned by exactly one of a user or an organization (a DB
// CHECK enforces `num_nonnulls(user_id, organization_id) = 1`). This module is
// the single net-new create/upsert path for that table — `entitlements.ts` only
// ever reads it via `include`. The Stripe-facing services (customer /
// payment-method) call `findOrCreateBillingAccount` before touching Stripe so a
// row always exists to cache the customer id + card fields onto.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';

import { type BillingAccount } from '../../../generated/client';

import { BillingServiceError } from './billing-errors';
import { isUserOwner, type LedgerOwner } from './ledger-types';

/** Prisma unique-constraint (P2002) discriminator — see team/ledger services. */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/**
 * Confirm the referenced user / org exists before we create a billing account
 * for it. The owner FKs are `onDelete: Restrict`, so a bad id would surface as
 * a P2003 FK violation — we pre-check to return a clean 404 instead.
 */
async function assertOwnerExists(owner: LedgerOwner): Promise<void> {
  const found = isUserOwner(owner)
    ? await prisma.user.findUnique({
        where: { id: owner.userId },
        select: { id: true },
      })
    : // `findFirst` (not `findUnique`) so the tombstone guard can join the
      // predicate: a deleted org must never get live billing re-attached to it,
      // and this is the single create path for `billing_accounts` (CAN-2220).
      await prisma.organization.findFirst({
        where: {
          id: owner.organizationId,
          deletedAt: null,
          personalOwnerUserId: null,
        },
        select: { id: true },
      });
  if (!found) {
    throw new BillingServiceError(404, 'Owner not found');
  }
}

/**
 * Reverse lookup: find a billing account by its cached Stripe customer id. Safe
 * as a `findUnique` because `stripeCustomerId` is `@unique`. Returns `null` when
 * no account has claimed that customer id yet — the webhook treats that as an
 * expected skip (log + 200) rather than an error.
 */
export async function findBillingAccountByStripeCustomerId(
  stripeCustomerId: string,
): Promise<BillingAccount | null> {
  return prisma.billingAccount.findUnique({ where: { stripeCustomerId } });
}

/**
 * Recover the `LedgerOwner` from a persisted account. A DB CHECK guarantees
 * exactly one of `userId` / `organizationId` is set, so the throw is a
 * defensive invariant guard (never expected in practice). Branches on `!= null`
 * explicitly — ESLint bans the non-null assertion (`!`).
 */
export function ownerFromBillingAccount(account: BillingAccount): LedgerOwner {
  if (account.userId != null) {
    return { userId: account.userId };
  }
  if (account.organizationId != null) {
    return { organizationId: account.organizationId };
  }
  throw new BillingServiceError(500, 'Billing account has no owner');
}

/**
 * Return the owner's `BillingAccount`, creating it on first use. Idempotent:
 * `upsert` keyed on the unique owner column returns the existing row when one is
 * present, and a P2002 race (two concurrent first-time creators) is recovered by
 * re-reading the row the winner created.
 */
export async function findOrCreateBillingAccount(
  owner: LedgerOwner,
): Promise<BillingAccount> {
  await assertOwnerExists(owner);
  try {
    if (isUserOwner(owner)) {
      return await prisma.billingAccount.upsert({
        where: { userId: owner.userId },
        create: { userId: owner.userId },
        update: {},
      });
    }
    return await prisma.billingAccount.upsert({
      where: { organizationId: owner.organizationId },
      create: { organizationId: owner.organizationId },
      update: {},
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const existing = await prisma.billingAccount.findUnique({
        where: isUserOwner(owner)
          ? { userId: owner.userId }
          : { organizationId: owner.organizationId },
      });
      if (existing) {
        return existing;
      }
    }
    throw error;
  }
}
