import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../../generated/client';
import type { LedgerOwner } from '../ledger-types';
import { BillingAdminServiceError } from './errors';

export interface ResolvedBillingAccountRow {
  id: number;
  externalId: string;
  creditPriceOverrideUsd?: Prisma.Decimal | null;
  unitPriceOverrideUsd: Prisma.Decimal | null;
  creditAllotmentOverrideCredits: Prisma.Decimal | null;
  stripeCustomerId: string | null;
  defaultPaymentMethodId: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
}

export interface ResolvedOwner {
  ownerType: 'user' | 'organization';
  userId: number | null;
  organizationId: number | null;
  owner: LedgerOwner;
  externalId: string;
  email: string | null;
  trialEndsAt: Date | null;
  account: ResolvedBillingAccountRow | null;
}

const ACCOUNT_SELECT = {
  id: true,
  externalId: true,
  creditPriceOverrideUsd: true,
  unitPriceOverrideUsd: true,
  creditAllotmentOverrideCredits: true,
  stripeCustomerId: true,
  defaultPaymentMethodId: true,
  cardBrand: true,
  cardLast4: true,
  cardExpMonth: true,
  cardExpYear: true,
} satisfies Prisma.BillingAccountSelect;

function isEmailQuery(query: string): boolean {
  return query.includes('@');
}

export async function resolveBillingOwner(
  query: string,
): Promise<ResolvedOwner> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new BillingAdminServiceError(
      400,
      'An account identifier is required',
    );
  }

  const user = isEmailQuery(trimmed)
    ? await prisma.user.findUnique({
        where: { email: trimmed.toLowerCase() },
        select: {
          id: true,
          externalId: true,
          email: true,
          trialEndsAt: true,
          billingAccount: { select: ACCOUNT_SELECT },
        },
      })
    : await prisma.user.findUnique({
        where: { externalId: trimmed },
        select: {
          id: true,
          externalId: true,
          email: true,
          trialEndsAt: true,
          billingAccount: { select: ACCOUNT_SELECT },
        },
      });

  if (user) {
    return {
      ownerType: 'user',
      userId: user.id,
      organizationId: null,
      owner: { userId: user.id },
      externalId: user.externalId,
      email: user.email,
      trialEndsAt: user.trialEndsAt,
      account: user.billingAccount,
    };
  }

  if (!isEmailQuery(trimmed)) {
    const organization = await prisma.organization.findUnique({
      where: { externalId: trimmed },
      select: {
        id: true,
        externalId: true,
        trialEndsAt: true,
        billingAccount: { select: ACCOUNT_SELECT },
      },
    });
    if (organization) {
      return {
        ownerType: 'organization',
        userId: null,
        organizationId: organization.id,
        owner: { organizationId: organization.id },
        externalId: organization.externalId,
        email: null,
        trialEndsAt: organization.trialEndsAt,
        account: organization.billingAccount,
      };
    }
  }

  throw new BillingAdminServiceError(
    404,
    `No billing owner found for "${trimmed}"`,
  );
}
