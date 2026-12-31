import { prisma } from '@/lib/prisma';

import { type BillingAccount } from '../../../generated/client';

import { BillingServiceError } from './billing-errors';
import { isUserOwner, type LedgerOwner } from './ledger-types';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

async function assertOwnerExists(owner: LedgerOwner): Promise<void> {
  const found = isUserOwner(owner)
    ? await prisma.user.findUnique({
        where: { id: owner.userId },
        select: { id: true },
      })
    : await prisma.organization.findFirst({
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

export async function findBillingAccountByStripeCustomerId(
  stripeCustomerId: string,
): Promise<BillingAccount | null> {
  return prisma.billingAccount.findUnique({ where: { stripeCustomerId } });
}

export function ownerFromBillingAccount(account: BillingAccount): LedgerOwner {
  if (account.userId != null) {
    return { userId: account.userId };
  }
  if (account.organizationId != null) {
    return { organizationId: account.organizationId };
  }
  throw new BillingServiceError(500, 'Billing account has no owner');
}

export async function findOrCreateBillingAccount(
  owner: LedgerOwner,
): Promise<BillingAccount> {
  await assertOwnerExists(owner);
  const where = isUserOwner(owner)
    ? { userId: owner.userId }
    : { organizationId: owner.organizationId };
  const current = await prisma.billingAccount.findUnique({ where });
  if (current) {
    return current;
  }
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
      const existing = await prisma.billingAccount.findUnique({ where });
      if (existing) {
        return existing;
      }
    }
    throw error;
  }
}
