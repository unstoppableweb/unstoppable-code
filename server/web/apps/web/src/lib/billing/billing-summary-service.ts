import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Billing summary service (CAN-1027 / T9, plan section 5).
//
// Read-only projection of a user's or org's billing state for the account /
// team billing panels and app chrome. Subscriptions are gone, so the tier-era
// fields (plan, trial, next billing, seats, lapse, cancellation) keep their
// wire keys with constant empty values for shipped clients; the live content is
// the card on file, the wallet balance and the capability list.
//
// A missing `BillingAccount` NEVER 404s — the summary renders gracefully with
// `paymentMethod: null`.
// ---------------------------------------------------------------------------

import {
  type BillingCapability,
  type BillingPresentation,
  type ModelLibraryAccess,
} from '@canopy/protocol';
import type { OrgTeamsLapseReason } from '@canopy/protocol/settings/organization';

import { prisma } from '@/lib/prisma';
import { type ConcurrencyGate, UNBOUNDED_GATE } from '@/lib/concurrency';

import {
  type EntitlementSource,
  resolveUserEntitlements,
} from './entitlements';
import { getBalance } from './ledger-service';
import {
  LEGACY_ENTITLEMENT_SOURCE,
  LEGACY_FREE_ACCESS,
  LEGACY_LAPSE,
  LEGACY_PLAN,
  LEGACY_TRIAL,
  legacyAllCapabilities,
} from './legacy-wire-constants';
import { requireMembership } from '../teams/team-service';

export type BillingModel = 'FLAT' | 'PER_SEAT';

/** Live subscription status set (mirrors the entitlements resolver). */
export type BillingLiveStatus = 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED';

export interface BillingSummaryPlan {
  key: string;
  displayName: string;
  billingModel: BillingModel;
}

export interface BillingSummaryPaymentMethod {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/**
 * The account / org billing summary wire shape. Every tier-era field (plan,
 * status, trial, next billing, seats, lapse, cancellation, complimentary) is
 * kept because shipped clients validate it, and now always carries its empty
 * value: subscriptions are gone.
 */
export interface BillingSummary {
  /** Current plan by entitlement precedence; null when no plan / trial / coverage. */
  plan: BillingSummaryPlan | null;
  /** Live subscription status, else null. */
  status: BillingLiveStatus | null;
  /** Active trial window from entitlements, else null. */
  trial: { active: boolean; endsAt: string } | null;
  /** ISO next-billing date: trial end while trialing, else the sub period end. */
  nextBillingDate: string | null;
  /** Projected next charge in USD; null when there is no billing basis. */
  nextBillingAmountUsd: number | null;
  /**
   * The USD amount a personal account would be charged to subscribe to its
   * default paid tier (Pro) right now — the authoritative "Pay $X" figure for
   * the account subscribe CTA, so a free user (whose `nextBillingAmountUsd` is
   * null) still gets a real price. Reflects any per-account price override.
   * Null for org summaries and when no default paid plan resolves.
   */
  upgradeChargeUsd?: number | null;
  /** Seat count for orgs on a PER_SEAT plan, else null. */
  seatCount: number | null;
  /** Cached default-card display, or null until a card is on file (T7). */
  paymentMethod: BillingSummaryPaymentMethod | null;
  /** Wallet balance from the AI-credit ledger; 0 for accounts with no rows. */
  walletBalanceUsd: number;
  /** De-duped capability union from entitlements. */
  capabilities: BillingCapability[];
  /**
   * When the owner's free trial ENDED, if it is already past — else null. See
   * `OrgEntitlements.trialEndedAt`: `trial` goes null the moment the trial
   * expires, so without this the ended date is simply not available to the UI
   * and the lapsed copy has no date to name.
   *
   * Populated on the ORG path only. A personal account's lapsed state is not a
   * gated surface, so `getUserBillingSummary` leaves it null.
   */
  trialEndedAt: string | null;
  /**
   * WHY the org lost coverage, or null when it has coverage (or on the personal
   * path, which is not a gated surface).
   *
   * Carried alongside {@link trialEndedAt} because that field alone cannot
   * answer it: `trialEndedAt` is populated for ANY org past its trial window,
   * including one that subscribed afterwards and paid for a year before
   * cancelling. Copy driven by the date alone therefore tells a cancelled
   * customer their *trial* ended and points them at a plan they already bought.
   * See `OrgEntitlements.lapseReason`.
   */
  lapseReason: OrgTeamsLapseReason | null;
  /** Human-readable, no-emdash notes (missing card, org coverage). */
  coverageNotes: string[];
  /**
   * Set when a live subscription is flagged to end at period close; null
   * otherwise.
   *
   * LOAD-BEARING: a pending-cancel subscription stays `ACTIVE` (or `TRIALING`)
   * until the renewal sweep transitions it, so `status` alone can never tell the
   * UI that a cancellation is pending. Without this field a silently-canceling
   * plan renders as a perfectly normal one.
   */
  pendingCancellation: PendingCancellationSummary | null;
  /**
   * True when the live subscription is an admin-granted complimentary plan
   * (`metadata.complimentary`, see `complimentary.ts`). The row is priced at
   * $0, so the UI shows "Complimentary" instead of a $0.00 next charge.
   */
  complimentary: boolean;
}

/** The pending-cancel window surfaced on a {@link BillingSummary}. */
export interface PendingCancellationSummary {
  /** ISO date the plan ends and access stops. */
  effectiveAt: string;
  /** ISO date the cancellation was recorded, when known. */
  requestedAt: string | null;
}

interface CardColumns {
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
}

const CARD_SELECT = {
  cardBrand: true,
  cardLast4: true,
  cardExpMonth: true,
  cardExpYear: true,
} as const;

function buildPaymentMethod(
  account: CardColumns | null,
): BillingSummaryPaymentMethod | null {
  if (!account) {
    return null;
  }
  const { cardBrand, cardLast4, cardExpMonth, cardExpYear } = account;
  // All four fields must be present; T7 populates them from Stripe.
  if (
    cardBrand === null ||
    cardLast4 === null ||
    cardExpMonth === null ||
    cardExpYear === null
  ) {
    return null;
  }
  return {
    brand: cardBrand,
    last4: cardLast4,
    expMonth: cardExpMonth,
    expYear: cardExpYear,
  };
}

/**
 * compat: the tier-era summary fields, all empty. Shipped clients require the
 * keys; no plan, trial, renewal, seat charge or lapse exists.
 */
function retiredTierFields(): Omit<
  BillingSummary,
  'paymentMethod' | 'walletBalanceUsd' | 'capabilities'
> {
  return {
    plan: LEGACY_PLAN,
    status: null,
    trial: LEGACY_TRIAL,
    nextBillingDate: null,
    nextBillingAmountUsd: null,
    upgradeChargeUsd: null,
    seatCount: null,
    trialEndedAt: null,
    lapseReason: LEGACY_LAPSE,
    coverageNotes: [],
    pendingCancellation: null,
    complimentary: false,
  };
}

/** Summary for an owner that no longer exists: nothing on file, no capabilities. */
function emptySummary(): BillingSummary {
  return {
    ...retiredTierFields(),
    paymentMethod: null,
    walletBalanceUsd: 0,
    capabilities: [],
  };
}

/**
 * Personal billing summary for the authenticated user. Never throws for a
 * missing `BillingAccount`.
 */
export async function getUserBillingSummary(user: {
  id: number;
  externalId: string;
}): Promise<BillingSummary> {
  const owner = await prisma.user.findUnique({
    where: { externalId: user.externalId },
    select: { billingAccount: { select: CARD_SELECT } },
  });
  if (!owner) {
    return emptySummary();
  }
  const balance = await getBalance({ userId: user.id });
  return {
    ...retiredTierFields(),
    paymentMethod: buildPaymentMethod(owner.billingAccount),
    walletBalanceUsd: balance.balanceUsd,
    capabilities: legacyAllCapabilities(),
  };
}

/**
 * Minimal billing projection for app-wide chrome (the trial-ending banner and
 * the account subscription pill).
 *
 * This is a deliberately much lighter query than {@link getUserBillingSummary}.
 * It resolves ONLY the plan display name, the trial window, and whether a card
 * is on file, and specifically SKIPS the wallet `getBalance` path (which reads
 * the ledger and can run `ensureOnDemandGrants`' owner-locked grant
 * transactions plus a separate RepeatableRead balance/FIFO transaction) as well
 * as all seat / capability / next-billing composition. Chrome is resolved on
 * effectively every authenticated page render, so it must not carry that
 * per-request wallet-ledger cost. It needs only `externalId` (no numeric `id`,
 * since the wallet lookup that required it is gone).
 */
export interface BillingChromeSummary {
  /** Personal access already resolved by this request's entitlement read. */
  modelLibrary?: ModelLibraryAccess;
  /** Current plan key (e.g. `individual`), or null when there is no plan. */
  planKey: string | null;
  planDisplayName: string | null;
  trial: { active: boolean; endsAt: string } | null;
  hasPaymentMethod: boolean;
  /** Precedence winner for the entitlement (`trial`/`subscription`/…). */
  source: EntitlementSource;
  /**
   * The highest-priced plan the user should SEE (across their own live
   * subscription and the orgs they MANAGE, incl. a trialing org), or null when
   * there is none. DISTINCT from `planKey`/`source`, which stay the
   * wallet-primary grant that credits/gating depend on. Chrome consumers (the
   * account pill, the pricing "Current plan" state) prefer this so an org owner
   * on a pricier (even trialing) org sees that plan instead of a cheaper personal
   * one. See {@link import('./entitlements').Entitlements.displayPlan}.
   */
  displayPlan: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  /** Retired conversion-tier presentation, always null. */
  billingPresentation: BillingPresentation | null;
  /**
   * Set when the user's own live subscription is flagged to end at period close.
   *
   * Read straight off the entitlements resolver, which ALREADY loads the live
   * subscription rows — deliberately NOT a second query. Chrome resolves on
   * nearly every authenticated page render, so it must not grow a round trip.
   * The pricing / checkout CTAs use this to render the re-subscribe lockout
   * instead of a dead-end "Subscribe" click.
   */
  pendingCancellation: PendingCancellationSummary | null;
  /**
   * True when the entitlements resolver reports free app access. Chrome then
   * drops every plan, trial, and upgrade surface and keeps only AI Credits.
   */
  freeAccess: boolean;
}

export async function getUserBillingChromeSummary(
  user: {
    externalId: string;
  },
  gate: ConcurrencyGate = UNBOUNDED_GATE,
  options: {
    /** Retired: the presentation is always null. Accepted for old callers. */
    readonly includeBillingPresentation?: boolean;
    readonly optionalModelLibrary?: boolean;
  } = {},
): Promise<BillingChromeSummary> {
  const [entitlements, owner] = await Promise.all([
    gate.run(() =>
      options.optionalModelLibrary
        ? resolveUserEntitlements(user.externalId, {
            optionalModelLibrary: true,
          })
        : resolveUserEntitlements(user.externalId),
    ),
    gate.run(() =>
      prisma.user.findUnique({
        where: { externalId: user.externalId },
        select: { billingAccount: { select: CARD_SELECT } },
      }),
    ),
  ]);

  return {
    // compat: chrome keeps the tier-era keys with their empty values.
    planKey: null,
    planDisplayName: null,
    trial: LEGACY_TRIAL,
    hasPaymentMethod:
      buildPaymentMethod(owner?.billingAccount ?? null) !== null,
    source: LEGACY_ENTITLEMENT_SOURCE,
    displayPlan: null,
    billingPresentation: null,
    pendingCancellation: null,
    freeAccess: LEGACY_FREE_ACCESS,
    modelLibrary: entitlements.modelLibrary,
  };
}

/**
 * Org billing summary. Any member may view — `requireMembership` throws
 * `TeamServiceError(404)` for non-members / unknown orgs before any billing
 * data is read.
 */
export async function getOrgBillingSummary(
  actor: { id: number },
  orgExternalId: string,
): Promise<BillingSummary> {
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);

  const org = await prisma.organization.findUnique({
    where: { externalId: orgExternalId },
    select: { billingAccount: { select: CARD_SELECT } },
  });
  if (!org) {
    return emptySummary();
  }
  const balance = await getBalance({ organizationId: membership.orgId });
  return {
    ...retiredTierFields(),
    paymentMethod: buildPaymentMethod(org.billingAccount),
    walletBalanceUsd: balance.balanceUsd,
    capabilities: legacyAllCapabilities(),
  };
}
