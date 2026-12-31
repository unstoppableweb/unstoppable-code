import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForApiUser } from '@/lib/feature-flags/model-library';
import type { ModelLibraryAccess } from '@canopy/protocol';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';

import type { AiCreditsNoBillingSourceReason } from '@canopy/protocol';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CanopyApiAuthOptions,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getBalance, getRawBalance } from '@/lib/billing/ledger-service';
import { prisma } from '@/lib/prisma';
import { isPersonalOrganization } from '@/lib/teams/personal-organization';
import type { WorkOwnerResolution } from '@/lib/work-owner/verified-work-owner';

export interface BilledSource {
  user?: CurrentCanopyApiUser;
  userId: number;
  email: string;
  isGuest: boolean;
  modelLibraryRequiresPurchase?: () => Promise<boolean>;
  resolveModelLibraryAccess: (
    owner: VerifiedWorkOwner,
  ) => Promise<ModelLibraryAccess>;
  fundingOrganizationId: number | null;
  resolveFunding?: (
    owner: Promise<WorkOwnerResolution>,
  ) => Promise<FundingDecision>;
  workOwner?: Exclude<WorkOwnerResolution, { status: 'refused' }>;
  resolveWorkOwner?: () => Promise<WorkOwnerResolution>;
  session?: {
    apiKeyId: number;
    tokenHash: string;
    coreSessionId: string | null;
    spentCredits: string;
    ceilingCredits: string | null;
  };
}

export interface ResolvedBillingContext {
  user: CurrentCanopyApiUser;
  billed: BilledSource;
}

export interface FundingOrganization {
  id: number;
  externalId: string;
}

export type ScopedOrgPool =
  | { status: 'wallet-only' }
  | { status: 'eligible'; organizationId: number }
  | {
      status: 'unavailable';
      organizationId: number;
      reason: 'not_capable' | 'empty';
    };

export type FundingDecision =
  | { funded: true; fundingOrganizationId: number | null }
  | {
      funded: false;
      fundingOrganizationId: null;
      reason: AiCreditsNoBillingSourceReason;
    };

export function fundingOrganizationOf(
  workOwner: WorkOwnerResolution,
): FundingOrganization | null {
  return workOwner.status === 'verified' &&
    workOwner.owner.kind === 'organization'
    ? { id: workOwner.owner.id, externalId: workOwner.owner.externalId }
    : null;
}

async function canHoldCreditPool(organizationId: number): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { personalOwnerUserId: true },
  });
  return org !== null && !isPersonalOrganization(org);
}

export async function resolveScopedOrgPool(
  organization: FundingOrganization | null,
): Promise<ScopedOrgPool> {
  if (!organization) return { status: 'wallet-only' };
  const [capable, balance] = await Promise.all([
    canHoldCreditPool(organization.id),
    getRawBalance({ organizationId: organization.id }),
  ]);
  if (!capable) {
    return {
      status: 'unavailable',
      organizationId: organization.id,
      reason: 'not_capable',
    };
  }
  if (balance <= 0) {
    return {
      status: 'unavailable',
      organizationId: organization.id,
      reason: 'empty',
    };
  }
  return { status: 'eligible', organizationId: organization.id };
}

export async function resolveFundingDecision(input: {
  userId: number;
  organization: FundingOrganization | null;
  walletBalance?: number;
}): Promise<FundingDecision> {
  const [wallet, pool] = await Promise.all([
    input.walletBalance === undefined
      ? getBalance({ userId: input.userId }).then((value) =>
          Number(value.balanceCredits),
        )
      : input.walletBalance,
    resolveScopedOrgPool(input.organization),
  ]);
  const fundingOrganizationId =
    pool.status === 'eligible' ? pool.organizationId : null;
  if (wallet > 0 || fundingOrganizationId !== null) {
    return { funded: true, fundingOrganizationId };
  }
  return {
    funded: false,
    fundingOrganizationId: null,
    reason: input.organization
      ? 'organization_pool_unavailable'
      : 'personal_wallet_empty',
  };
}

function canopy(user: CurrentCanopyApiUser): BilledSource {
  let flag: Promise<boolean> | undefined;
  const evaluate = (): Promise<boolean> =>
    (flag ??= isModelLibraryRequiresPurchaseForApiUser(user));
  return {
    modelLibraryRequiresPurchase: evaluate,
    user,
    userId: user.id,
    email: user.email,
    isGuest: isGuestPrincipal(user),
    fundingOrganizationId: null,
    resolveModelLibraryAccess: createModelLibraryAccessResolver(
      { id: user.id, isGuest: isGuestPrincipal(user) },
      evaluate,
    ),
    ...(user.apiKeySource === 'COWORK_SESSION' && user.sessionToken
      ? {
          session: {
            apiKeyId: user.apiKeyId,
            ...user.sessionToken,
          },
        }
      : {}),
  };
}

export async function hasAnyFundedOrgPool(userId: number): Promise<boolean> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(userId),
    select: { organization: { select: { id: true } } },
  });

  if (memberships.length === 0) {
    return false;
  }

  const balances = await Promise.all(
    memberships.map((membership) =>
      getRawBalance({ organizationId: membership.organization.id }),
    ),
  );
  return balances.some((balance) => balance > 0);
}

export async function resolveBillingSource(
  request: Request,
  preAuthedUser?: CurrentCanopyApiUser,
  authOptions?: CanopyApiAuthOptions,
): Promise<ResolvedBillingContext | Response> {
  let user: CurrentCanopyApiUser;
  if (preAuthedUser) {
    user = preAuthedUser;
  } else {
    const authResult = await getCurrentCanopyApiUser(request, authOptions);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }
    user = authResult.user;
  }

  const walletBalance = getBalance({ userId: user.id });
  void walletBalance.catch(() => undefined);
  const billed = canopy(user);
  billed.resolveFunding = async (ownerPromise) => {
    const [owner, balance] = await Promise.all([ownerPromise, walletBalance]);
    return resolveFundingDecision({
      userId: user.id,
      organization: fundingOrganizationOf(owner),
      walletBalance: Number(balance.balanceCredits),
    });
  };
  return { user, billed };
}
