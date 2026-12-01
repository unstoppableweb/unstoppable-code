// ---------------------------------------------------------------------------
// Billing admin — owner/account resolver (CAN-1029 / T14).
//
// Bridges the numeric-id vs externalId boundary (Risk 2): `ledger-service` owner
// ids are numeric DB ids, while the admin API addresses owners by their public
// `externalId` (or, for users, email). This resolver takes an untrusted query
// string, finds the owning User or Organization, and returns both the numeric
// `LedgerOwner` the ledger needs and the (optional) `BillingAccount` row admin
// reads project. It never creates rows — a missing owner is a typed 404.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../../generated/client';
import type { LedgerOwner } from '../ledger-types';
import { BillingAdminServiceError } from './errors';

/** The `BillingAccount` columns the admin surface reads. */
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
  /** Numeric owner id for the resolved entity (exactly one is set). */
  userId: number | null;
  organizationId: number | null;
  /** The `LedgerOwner` discriminated union the ledger service consumes. */
  owner: LedgerOwner;
  /** The owning entity's public identifier. */
  externalId: string;
  /** Owner email (users only; `null` for organizations). */
  email: string | null;
  trialEndsAt: Date | null;
  /** The owner's billing account, or `null` if one has not been created yet. */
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

/**
 * Resolve a billing owner from an untrusted `query` that is either a user email,
 * a user `externalId`, or an organization `externalId`. Users are matched before
 * organizations. Throws `BillingAdminServiceError(400)` for an empty query and
 * `(404)` when nothing matches.
 */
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
        // Emails are stored lowercased (see `normalizeEmailAddress`), and
        // `User.email` is a case-sensitive unique column, so normalize the
        // query side to avoid a false 404 on a differently-cased address.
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
