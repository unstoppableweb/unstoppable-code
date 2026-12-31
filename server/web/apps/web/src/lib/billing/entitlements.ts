import {
  can,
  type Entitlements,
  type EntitlementSource,
  type BillingCapability,
  type ModelLibraryAccess,
} from '@canopy/protocol';

import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { resolveModelLibraryAccess } from './model-library-access';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import {
  isPersonalOrganization,
  visibleMembershipWhere,
} from '@/lib/teams/personal-organization';
import { canEditOrg } from '@/lib/teams/team-permissions';
import type { OrgTeamsLapseReason } from '@/lib/teams/types';

import { type Prisma } from '../../../generated/client';

import {
  creditPriceUsdFromOverride,
  FREE_LIST_CREDIT_PRICE_USD,
} from './credit-price';
import {
  LEGACY_BILLING_ACTIVE,
  LEGACY_ENTITLEMENT_SOURCE,
  LEGACY_FREE_ACCESS,
  LEGACY_LAPSE,
  LEGACY_PLAN,
  LEGACY_TRIAL,
  legacyAllCapabilities,
} from './legacy-wire-constants';

export type { Entitlements, EntitlementSource };
export { can };

export { resolveOwnerCreditPriceUsd } from './credit-price';

export interface EntitlementPendingCancellation {
  effectiveAt: string;
  requestedAt: string | null;
}

export interface UserEntitlements extends Entitlements {
  pendingCancellation: EntitlementPendingCancellation | null;
}

export interface OrgEntitlements {
  freeAccess?: boolean;
  aiCreditPriceUsd?: number;
  personal?: true;
  billingActive: boolean;
  plan: { key: string; displayName: string } | null;
  source: 'trial' | 'subscription' | 'none';
  trial: { active: boolean; endsAt: string } | null;
  trialEndedAt: string | null;
  lapseReason: OrgTeamsLapseReason | null;
  capabilities: BillingCapability[];
}

export async function resolveBillingManageableOrg(user: {
  id: number;
}): Promise<{ id: string; name: string } | null> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(user.id),
    select: {
      role: true,
      organization: { select: { externalId: true, name: true } },
    },
  });
  const manageable = memberships.filter(({ role }) => canEditOrg(role));
  if (manageable.length !== 1) {
    return null;
  }
  const { organization } = manageable[0];
  return { id: organization.externalId, name: organization.name };
}

export async function resolveUserEntitlements(
  userExternalId: string,
  opts?: {
    includeManageableOrg?: boolean;
    modelLibraryRequiresPurchase?: boolean;
    modelLibraryIsGuest?: boolean;
    optionalModelLibrary?: boolean;
  },
): Promise<UserEntitlements> {
  const user = await prisma.user.findUnique({
    where: { externalId: userExternalId },
    select: {
      id: true,
      externalId: true,
      email: true,
      isAnonymous: true,
      billingAccount: { select: { creditPriceOverrideUsd: true } },
    },
  });

  if (!user) {
    return {
      modelLibrary:
        (opts?.modelLibraryRequiresPurchase ??
        (await isModelLibraryRequiresPurchaseForBrowserUser({
          email: 'anonymous-model-catalog',
        })))
          ? 'needs_sign_in_then_purchase'
          : 'needs_sign_in',
      plan: LEGACY_PLAN,
      source: LEGACY_ENTITLEMENT_SOURCE,
      trial: LEGACY_TRIAL,
      capabilities: [],
      coveringOrgs: [],
      billingManageableOrg: null,
      aiCreditPriceUsd: FREE_LIST_CREDIT_PRICE_USD,
      pendingCancellation: null,
    };
  }

  let modelLibrary: ModelLibraryAccess | undefined;
  try {
    modelLibrary = await resolveModelLibraryAccess({
      principal: {
        id: user.id,
        isGuest: opts?.modelLibraryIsGuest ?? user.isAnonymous,
      },
      owner: { kind: 'personal' },
      requiresPurchase:
        opts?.modelLibraryRequiresPurchase ??
        (await isModelLibraryRequiresPurchaseForBrowserUser(user)),
    });
  } catch (error) {
    if (!opts?.optionalModelLibrary) throw error;
    logger.error(
      'Failed to resolve optional billing chrome model library access',
      {
        externalId: userExternalId,
        error,
      },
    );
  }

  return {
    freeAccess: LEGACY_FREE_ACCESS,
    modelLibrary,
    plan: LEGACY_PLAN,
    source: LEGACY_ENTITLEMENT_SOURCE,
    trial: LEGACY_TRIAL,
    capabilities: legacyAllCapabilities(),
    coveringOrgs: [],
    hasPaidOrgSeatCoverage: false,
    billingManageableOrg: opts?.includeManageableOrg
      ? await resolveBillingManageableOrg({ id: user.id })
      : null,
    displayPlan: null,
    aiCreditPriceUsd: creditPriceUsdFromOverride(
      user.billingAccount?.creditPriceOverrideUsd,
    ),
    pendingCancellation: null,
  };
}

const ORG_ENTITLEMENT_SELECT = {
  externalId: true,
  personalOwnerUserId: true,
  billingAccount: { select: { creditPriceOverrideUsd: true } },
} as const;

interface OrgEntitlementRow {
  personalOwnerUserId: number | null;
  billingAccount: { creditPriceOverrideUsd: Prisma.Decimal | null } | null;
}

function entitlementsForOrg(org: OrgEntitlementRow): OrgEntitlements {
  if (isPersonalOrganization(org)) {
    return {
      ...noOrgEntitlements(),
      personal: true,
      freeAccess: LEGACY_FREE_ACCESS,
    };
  }
  return {
    freeAccess: LEGACY_FREE_ACCESS,
    aiCreditPriceUsd: creditPriceUsdFromOverride(
      org.billingAccount?.creditPriceOverrideUsd,
    ),
    billingActive: LEGACY_BILLING_ACTIVE,
    plan: LEGACY_PLAN,
    source: LEGACY_ENTITLEMENT_SOURCE,
    trial: LEGACY_TRIAL,
    trialEndedAt: null,
    lapseReason: LEGACY_LAPSE,
    capabilities: legacyAllCapabilities(),
  };
}

function noOrgEntitlements(): OrgEntitlements {
  return {
    billingActive: false,
    plan: null,
    source: 'none',
    trial: null,
    trialEndedAt: null,
    lapseReason: null,
    capabilities: [],
  };
}

export async function resolveOrgEntitlements(
  organizationExternalId: string,
): Promise<OrgEntitlements> {
  const org = await prisma.organization.findUnique({
    where: { externalId: organizationExternalId },
    select: ORG_ENTITLEMENT_SELECT,
  });
  return org ? entitlementsForOrg(org) : noOrgEntitlements();
}

export async function resolveOrgEntitlementsBatch(
  organizationExternalIds: readonly string[],
): Promise<Map<string, OrgEntitlements>> {
  const result = new Map<string, OrgEntitlements>();
  const unique = [...new Set(organizationExternalIds)];
  if (unique.length === 0) {
    return result;
  }

  const orgs = await prisma.organization.findMany({
    where: { externalId: { in: unique } },
    select: ORG_ENTITLEMENT_SELECT,
  });
  const byExternalId = new Map(orgs.map((org) => [org.externalId, org]));
  for (const externalId of unique) {
    const org = byExternalId.get(externalId);
    result.set(externalId, org ? entitlementsForOrg(org) : noOrgEntitlements());
  }
  return result;
}
