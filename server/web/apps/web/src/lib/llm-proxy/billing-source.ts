import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForApiUser } from '@/lib/feature-flags/model-library';
import type { ModelLibraryAccess } from '@canopy/protocol';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Per-request billing-source resolver (CAN-1034 / T13).
//
// The shared auth+billing entry point for AI-credit proxy routes. It resolves
// which ledger a request may bill against right now.
//
// Native Canopy is the only billing path (CAN-1557): the source is funded when
// the personal wallet has a positive balance OR the verified work-owner
// organization has an eligible pool; otherwise admission returns the existing
// `no_billing_source` response with a structured reason.
// ---------------------------------------------------------------------------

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

/**
 * The pinned per-request principal: the ledger a proxied request bills against
 * PLUS the attribution and entitlement facts that ride with it. The `email` is
 * the Canopy account email, carried only for upstream attribution — the ledger
 * itself is keyed on `userId`.
 *
 * Deliberately more than a bare ledger handle. `canopy()` below is the single
 * constructor, and `proxyToGateway` already requires a `BilledSource`, so a fact
 * recorded here reaches every forward path by construction — a future caller
 * cannot omit it the way it could omit an options-bag field.
 */
export interface BilledSource {
  user?: CurrentCanopyApiUser;
  userId: number;
  email: string;
  /**
   * Whether this principal is a GUEST (CAN-3026), from either mint path —
   * a desktop `csk_` guest (`apiKeySource: 'GUEST'`) or a browser guest
   * (`isAnonymous: true`). Guests may only reach the cheap model allowlist;
   * see `isGuestAllowedModelId` in `@canopy/protocol`.
   *
   * REQUIRED, not optional: an omitted flag would fail OPEN, which is exactly
   * the hole this field exists to close.
   */
  isGuest: boolean;
  modelLibraryRequiresPurchase?: () => Promise<boolean>;
  resolveModelLibraryAccess: (
    owner: VerifiedWorkOwner,
  ) => Promise<ModelLibraryAccess>;
  /** The one verified work-owner organization whose pool may fund this work. */
  fundingOrganizationId: number | null;
  /** Proxy-only admission: no request body may be sent until funding resolves. */
  resolveFunding?: (
    owner: Promise<WorkOwnerResolution>,
  ) => Promise<FundingDecision>;
  /**
   * The verified owner of this request's work (CAN-3462). The LLM proxy
   * routes set it before forwarding when it needs no database read (the
   * desktop claim); for a Cowork session key `proxyToGateway` sets it from
   * {@link resolveWorkOwner} inside admission, before any prompt byte is
   * released. A `refused` owner is never stored: the request is refused with
   * the marked body instead. Carried here so billing (CAN-3463) and policy
   * (CAN-3464) read the verified owner rather than re-parsing the claim.
   * Absent on non-proxy callers.
   */
  workOwner?: Exclude<WorkOwnerResolution, { status: 'refused' }>;
  /**
   * Deferred owner lookup for sources whose owner needs a database read (a
   * Cowork session's bound chat). Runs concurrently with
   * {@link resolveFunding} behind the body gate.
   */
  resolveWorkOwner?: () => Promise<WorkOwnerResolution>;
  /** Cowork-session accounting/guard context, absent for legacy full-access keys. */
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
  /** The authenticated principal; funding is decided after owner verification. */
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

/**
 * Whether an organization may hold a shared credit pool: any existing
 * organization except a personal one. There are no plan tiers, so this is the
 * whole of the former `org_credit_pool` capability check.
 */
async function canHoldCreditPool(organizationId: number): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { personalOwnerUserId: true },
  });
  return org !== null && !isPersonalOrganization(org);
}

/**
 * The org pool a verified work owner may draw on. The caller has already
 * verified membership (`fundingOrganizationOf` only yields an organization a
 * verified owner names); the pool funds work whenever its balance is above 0.
 */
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
    // `isGuestPrincipal` ORs the two signals rather than reading either alone.
    // TODAY both guest mints set `isAnonymous: true` — the desktop `csk_`
    // principal is synthesized that way in `guest-auth-service`, and the `User`
    // row it creates carries the same flag — so `apiKeySource === 'GUEST'` is
    // currently redundant for this field. It is kept because the two facts can
    // legitimately diverge: `apiKeySource` describes the CREDENTIAL this
    // request arrived on, `isAnonymous` the ACCOUNT behind it, and a future
    // guest-token mint against a non-anonymous row would otherwise silently
    // bill as a member. Reading the OR fails closed against that; reading
    // either alone would not.
    //
    // Note this is why cloud chat can key on `user.isAnonymous` alone
    // (`OwnedChat.ownerIsGuest`) and still cover desktop guests.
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

/** Admission-only compatibility probe for whether any membership has credits. */
export async function hasAnyFundedOrgPool(userId: number): Promise<boolean> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(userId),
    select: { organization: { select: { id: true } } },
  });

  // Visible memberships exclude personal organizations, so every one of these
  // orgs may hold a pool.
  if (memberships.length === 0) {
    return false;
  }

  // `getRawBalance`, not `getBalance`: this only asks "is the pool funded", and
  // `getBalance` additionally reads the frontier cursor and replays the FIFO
  // consumption split — which degrades to an unbounded full-history walk when an
  // org's cursor is absent or stale — only for that split to be discarded here.
  // The two are equivalent for an org owner because `ensureOnDemandGrants`
  // early-returns for any non-user owner, so no grant is being skipped. The
  // distinction now matters because this resolver is no longer proxy-only: it is
  // on the balance route the desktop banner polls twice after every turn, on the
  // credits summary, and on the chat pre-flight.
  //
  // `Promise.all` preserves array order, so membership (createdAt asc) draw
  // order is retained.
  const balances = await Promise.all(
    memberships.map((membership) =>
      getRawBalance({ organizationId: membership.organization.id }),
    ),
  );
  return balances.some((balance) => balance > 0);
}

/**
 * Resolve the per-request billing source. Returns a `ResolvedBillingContext` on
 * success, or an error `Response` to relay (401 from auth).
 *
 * When the caller has already resolved the csk_ user (e.g. a route that
 * authenticated up front), it can pass `preAuthedUser` to skip the redundant
 * `getCurrentCanopyApiUser` round-trip; the 401 relay is then the caller's
 * responsibility.
 */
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
  // The owner is resolved lazily by the proxy after admission. Observe this
  // eager read immediately so a rejected balance lookup cannot become an
  // unhandled rejection when admission returns before `resolveFunding` runs.
  // The original promise is still awaited below, preserving the rejection for
  // callers that do resolve funding.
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
