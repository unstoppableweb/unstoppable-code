// ---------------------------------------------------------------------------
// Capability entitlements resolver (CAN-1018 / CAN-1024 T6).
//
// There are no subscription tiers: every signed-in user and every organization
// holds every billing capability, with no plan, trial, seat coverage, lapse or
// monthly allotment. The tier-era fields stay on the wire as constants
// (`legacy-wire-constants.ts`) for shipped clients. What still varies per
// caller is the model library access, the organization a user can manage
// billing for, and the per-credit sale price (`credit-price.ts`).
//
// This module ignores `canopy-billing-enabled`: callers own that flag check.
//
// EXTERNAL IDs ONLY at the boundary: inputs are user/org externalIds (uuids).
// Internal numeric DB ids are never accepted or returned.
// ---------------------------------------------------------------------------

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
import { isPersonalOrganization } from '@/lib/teams/personal-organization';
import { canEditOrg } from '@/lib/teams/team-permissions';
import type { OrgTeamsLapseReason } from '@/lib/teams/types';
import { listOrganizationsForUser } from '@/lib/teams/team-service';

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

// `Entitlements`, `EntitlementSource`, and the pure `can()` helper are the
// serializable/pure wire contract and live in `@canopy/protocol` (shared with
// desktop). Re-exported here so existing web importers keep working.
export type { Entitlements, EntitlementSource };
export { can };

// The grant/sale price resolver lives in `credit-price.ts`; re-exported for the
// charge and top-up services that import it from here.
export { resolveOwnerCreditPriceUsd } from './credit-price';

/** compat: the retired pending-cancel window. Always `null` now. */
export interface EntitlementPendingCancellation {
  /** ISO date the plan ends. */
  effectiveAt: string;
  /** ISO date the cancellation was recorded, when known. */
  requestedAt: string | null;
}

/** {@link Entitlements} plus the web-only (always `null`) cancellation signal. */
export interface UserEntitlements extends Entitlements {
  pendingCancellation: EntitlementPendingCancellation | null;
}

/**
 * An organization's entitlements. The tier-era fields (`plan`, `source`,
 * `trial`, `trialEndedAt`, `lapseReason`, `billingActive`) are constants for
 * every real organization and are kept only because shipped clients read them.
 */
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

// ---------------------------------------------------------------------------
// Entitlements.
// ---------------------------------------------------------------------------

/**
 * Resolve the single org this user can manage billing for (OWNER/ADMIN), for
 * desktop deep-link routing to `/organization/{id}/settings?tab=billing`.
 * Returns an org only when exactly one can be managed; zero or multiple
 * matches return `null` so callers never guess which organization the user
 * intended. Only resolved when `resolveUserEntitlements` is called with
 * `includeManageableOrg: true` (the desktop `/api/v1/entitlements` route).
 */
export async function resolveBillingManageableOrg(user: {
  id: number;
}): Promise<{ id: string; name: string } | null> {
  const orgs = await listOrganizationsForUser(user);
  const manageable = orgs.filter((org) => canEditOrg(org.role));
  if (manageable.length !== 1) {
    return null;
  }
  const only = manageable[0];
  return { id: only.id, name: only.name };
}

export async function resolveUserEntitlements(
  userExternalId: string,
  opts?: {
    includeManageableOrg?: boolean;
    modelLibraryRequiresPurchase?: boolean;
    modelLibraryIsGuest?: boolean;
    /** Chrome may omit unavailable model library access; enforcement stays strict. */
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

  // Every capability, no plan/trial/seat framing. Nothing here reads a
  // subscription, so older desktop builds unlock from the capability list.
  return {
    freeAccess: LEGACY_FREE_ACCESS,
    modelLibrary,
    plan: LEGACY_PLAN,
    source: LEGACY_ENTITLEMENT_SOURCE,
    trial: LEGACY_TRIAL,
    capabilities: legacyAllCapabilities(),
    coveringOrgs: [],
    // compat: shipped clients default a missing value to false.
    hasPaidOrgSeatCoverage: false,
    billingManageableOrg: opts?.includeManageableOrg
      ? await resolveBillingManageableOrg({ id: user.id })
      : null,
    // compat: shipped clients fall back to `plan` when this is missing.
    displayPlan: null,
    aiCreditPriceUsd: creditPriceUsdFromOverride(
      user.billingAccount?.creditPriceOverrideUsd,
    ),
    pendingCancellation: null,
  };
}

/** The org columns {@link entitlementsForOrg} reads. */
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
  // The org holds every capability and is never lapsed (shipped mobile builds
  // key off the lapse fields).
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

/**
 * What an org that does not exist (or was not found) is entitled to: nothing.
 * A personal organization reports the same shape, marked `personal`.
 */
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

/** Entitlements for ONE org, read fresh. */
export async function resolveOrgEntitlements(
  organizationExternalId: string,
): Promise<OrgEntitlements> {
  const org = await prisma.organization.findUnique({
    where: { externalId: organizationExternalId },
    select: ORG_ENTITLEMENT_SELECT,
  });
  return org ? entitlementsForOrg(org) : noOrgEntitlements();
}

/**
 * Entitlements for MANY orgs in one org query. Keyed by external id; an id
 * with no matching org gets the same empty entitlements the single-org path
 * returns, so callers never have to distinguish "absent" from "free".
 */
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
