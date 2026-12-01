import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// AI-credits summary service (CAN-1040 / T17).
//
// Read-only aggregator behind the account "AI credits wallet" card and the org
// "credit pool" card. It COMPOSES the pieces that already exist rather than
// recomputing any of them:
//   - `getBalance(owner)` — spendable balance + per-origin split.
//   - `getAutoTopUpSettings(owner)` + `getMonthlyAutoTopUpSpendUsd(owner)` — the
//     Claude-style auto-top-up toggle + month-to-date auto-spend meter.
//   - `resolveOwnerCreditPriceUsd(owner)` — the credit sale price the charge
//     path uses.
//   - the retired daily free-credit fields (`dailyDripCapCredits`, `dailyDrip`,
//     `nextRefillAt`): the allowance was removed (CAN-4771), so they are always
//     0 / `{ enabled: false, capCredits: 0 }` / null, kept because old clients
//     require them.
//   - the retired monthly allotment fields (`allotmentTotalCredits`,
//     `nextAllotmentAt`, `perSeatAllotmentCredits`): subscriptions are gone, so
//     they are always 0 / null, kept because old clients require them.
//   - "credits used": the last 30 days, ending at the captured `now`.
//   - active-source info — a personal wallet sits BEHIND a linked UD balance
//     (`udLinked` ⇒ `activeSource: 'unstoppable'`); org pools are always Canopy.
//
// Owner-generic under the hood (one composer serves the `{ userId }` wallet and
// the `{ organizationId }` pool), matching every other `LedgerOwner` service.
// Amounts cross the boundary as plain numbers; the balance/split come from
// `getBalance` already converted.
// ---------------------------------------------------------------------------

import type {
  AiCreditsOrgPoolFunding,
  AiCreditsSource,
} from '@canopy/protocol';
import type { CreditsUsagePeriodKind } from '@canopy/protocol/settings/billing';

import { legacyCreditLink } from '@/hosted/registry';
import { prisma } from '@/lib/prisma';
import {
  resolveScopedOrgPool,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';

import {
  getAutoTopUpSettings,
  getMonthlyAutoTopUpSpendUsd,
  type AutoTopUpSettings,
} from './auto-top-up-service';
import { resolveOwnerCreditPriceUsd } from './credit-price';
import { getBalance } from './ledger-service';
import {
  ownerWhere,
  type ConsumptionSplit,
  type LedgerOwner,
} from './ledger-types';
import { requireMembership } from '../teams/team-service';
import { canEditOrg, TeamServiceError } from '../teams/team-permissions';

/** Length of the window the "credits used" line is measured over. */
const USAGE_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Aggregated AI-credit state for a wallet ({ userId }) or a pool
 * ({ organizationId }). Powers the account wallet card and the org pool card.
 */
export interface CreditsSummary {
  /** Spendable balance in credits. */
  balanceCredits: number;
  /** Spendable balance in USD at the catalog rate. */
  balanceUsd: number;
  /**
   * Per-credit SALE price (USD) the owner pays when BUYING credits: the
   * owner's price override, else the list price. Distinct from the burn
   * valuation behind `balanceUsd`: this is what a credit COSTS to buy for this
   * owner, so the top-up UI can preview "you'll get ~N credits" from an
   * entered USD amount. Matches the price the grant path
   * (`resolveOwnerCreditPriceUsd`) would charge.
   */
  creditPriceUsd: number;
  /** Remaining spendable amount bucketed by origin (drip / allotment / purchased). */
  split: ConsumptionSplit;
  /** Retired monthly allotment, always `0`. Kept because old clients require it. */
  allotmentTotalCredits: number;
  /**
   * Retired daily free-credit cap, always `0` (CAN-4771). Kept for old clients,
   * which gate all daily free-credit UI strictly on it.
   */
  dailyDripCapCredits: number;
  /**
   * Retired daily free-credit opt-in, always `{ enabled: false, capCredits: 0 }`
   * (CAN-4771). Kept because old clients require the field.
   */
  dailyDrip: {
    enabled: boolean;
    capCredits: number;
  };
  /** Retired daily free-credit refill time, always null (CAN-4771). */
  nextRefillAt: string | null;
  /** Retired next-allotment time, always null. Kept for old clients. */
  nextAllotmentAt: string | null;
  /** Auto-top-up settings driving the toggle + spend meter. */
  autoTopUp: AutoTopUpSettings;
  /** Month-to-date auto-top-up spend (USD) — the auto-spend meter's numerator. */
  monthlySpentUsd: number;
  /**
   * Credits actually consumed in the usage window (Σ `USAGE` debits inside
   * `[usagePeriodStart, usagePeriodEnd]`, the last 30 days). Shown as the
   * plain-text "credits used" line on the wallet/pool cards.
   */
  usedThisCycleCredits: number;
  /** Start of the window `usedThisCycleCredits` is measured over (ISO). */
  usagePeriodStart: string;
  /**
   * End of that window (ISO). Always set now; typed nullable because old
   * clients still accept the retired calendar-month window.
   */
  usagePeriodEnd: string | null;
  /**
   * Which rule produced the window, always `rolling-30-days`. Typed as the wire
   * union because the retired kinds stay valid for old clients.
   */
  usagePeriodKind: CreditsUsagePeriodKind;
  /** ISO start of next month — when the auto-top-up spend meter resets. */
  monthlyResetAt: string;
  /** Which ledger the proxy would bill against right now (display). */
  activeSource: AiCreditsSource;
  /** True when a UD account is linked (Canopy credits sit behind UD). */
  udLinked: boolean;
  /** Eligible org pool covering an empty personal wallet, when present. */
  orgPool?: AiCreditsOrgPoolFunding | null;
  /** Seat count (org pools only). */
  seatCount?: number;
  /** Retired per-seat allotment, always `0` (org pools only). Kept for old clients. */
  perSeatAllotmentCredits?: number;
}

/** UTC start of the month AFTER `now` — when the month-to-date meter resets. */
function startOfNextMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** The closed "credits used" window `[now - 30 days, now]`. */
interface UsageWindow {
  start: Date;
  end: Date;
}

/**
 * Both bounds come from the one `now` the caller captured, so the start and end
 * can never straddle a clock tick, and a debit written after the read began
 * falls outside the window.
 */
function usageWindowEndingAt(now: Date): UsageWindow {
  return {
    start: new Date(now.getTime() - USAGE_WINDOW_DAYS * DAY_MS),
    end: new Date(now.getTime()),
  };
}

/**
 * Credits actually consumed in the usage window: Σ magnitude of the owner's
 * `USAGE` debits inside it, measured from real consumption.
 */
async function usedCreditsInWindow(
  owner: LedgerOwner,
  window: UsageWindow,
): Promise<number> {
  const agg = await prisma.aiCreditLedgerEntry.aggregate({
    _sum: { amountCredits: true },
    where: {
      ...ownerWhere(owner),
      transactionType: 'USAGE',
      createdAt: { gte: window.start, lte: window.end },
    },
  });
  const sum = agg._sum.amountCredits;
  if (sum === null) {
    return 0;
  }
  // USAGE rows are negative; the used magnitude is the negation, floored at 0.
  const used = -sum.toNumber();
  return used > 0 ? used : 0;
}

/** The "credits used" fields of a summary. */
function usageFields(
  window: UsageWindow,
  usedThisCycleCredits: number,
): Pick<
  CreditsSummary,
  | 'usedThisCycleCredits'
  | 'usagePeriodStart'
  | 'usagePeriodEnd'
  | 'usagePeriodKind'
> {
  return {
    usedThisCycleCredits,
    usagePeriodStart: window.start.toISOString(),
    usagePeriodEnd: window.end.toISOString(),
    usagePeriodKind: 'rolling-30-days',
  };
}

/**
 * Retired fields every summary still carries because old clients require them:
 * the daily free-credit allowance (CAN-4771) and the monthly allotment.
 */
// compat: shipped clients validate these as required fields.
const RETIRED_GRANT_FIELDS = {
  allotmentTotalCredits: 0,
  dailyDripCapCredits: 0,
  dailyDrip: { enabled: false, capCredits: 0 },
  nextRefillAt: null,
  nextAllotmentAt: null,
} as const;

/**
 * Personal AI-credits wallet summary for the authenticated user. Composes the
 * balance, auto-top-up settings + month-to-date spend, the sale price, and the
 * UD-link active-source signal.
 */
export async function getUserCreditsSummary(
  user: { id: number; externalId: string },
  opts?: {
    now?: Date;
    organization?: FundingOrganization;
  },
): Promise<CreditsSummary> {
  const now = opts?.now ?? new Date();
  const owner: LedgerOwner = { userId: user.id };
  const usageWindow = usageWindowEndingAt(now);

  const [
    balance,
    autoTopUp,
    monthlySpentUsd,
    usedThisCycleCredits,
    creditPriceUsd,
    linkedEmail,
  ] = await Promise.all([
    getBalance(owner),
    getAutoTopUpSettings(owner),
    getMonthlyAutoTopUpSpendUsd(owner, { now }),
    usedCreditsInWindow(owner, usageWindow),
    resolveOwnerCreditPriceUsd(owner),
    legacyCreditLink.linkedEmail(user.id),
  ]);

  const udLinked = linkedEmail !== null;
  const scopedPool = await resolveScopedOrgPool(opts?.organization ?? null);
  const orgPool =
    scopedPool.status === 'eligible' && opts?.organization
      ? await prisma.organization.findUnique({
          where: { id: opts.organization.id },
          select: { externalId: true, name: true },
        })
      : null;

  return {
    balanceCredits: balance.balanceCredits,
    balanceUsd: balance.balanceUsd,
    creditPriceUsd,
    split: balance.split,
    ...RETIRED_GRANT_FIELDS,
    autoTopUp,
    monthlySpentUsd,
    ...usageFields(usageWindow, usedThisCycleCredits),
    // The auto-top-up spend meter stays on CALENDAR months — it is enforced
    // against `BillingAccount.autoTopUpMaxMonthlyUsd`, a genuinely monthly cap.
    monthlyResetAt: startOfNextMonthUtc(now).toISOString(),
    // A linked UD balance is drawn down first, so the Canopy wallet sits behind
    // it; with no link the Canopy wallet is the active source.
    activeSource: udLinked ? 'unstoppable' : 'canopy',
    udLinked,
    orgPool: orgPool
      ? { orgId: orgPool.externalId, orgName: orgPool.name }
      : null,
  };
}

/**
 * Org credit-pool summary. Only OWNER/ADMIN may view:
 * `requireMembership` throws `TeamServiceError(404)` for non-members / unknown
 * orgs before any billing data is read. Org pools are always Canopy-sourced and
 * never carry a UD link.
 */
export async function getOrgCreditsSummary(
  actor: { id: number },
  orgExternalId: string,
  opts?: { now?: Date },
): Promise<CreditsSummary> {
  const now = opts?.now ?? new Date();
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view credits for this organization',
    );
  }
  const owner: LedgerOwner = { organizationId: membership.orgId };
  const usageWindow = usageWindowEndingAt(now);

  const [
    balance,
    autoTopUp,
    monthlySpentUsd,
    usedThisCycleCredits,
    creditPriceUsd,
    org,
  ] = await Promise.all([
    getBalance(owner),
    getAutoTopUpSettings(owner),
    getMonthlyAutoTopUpSpendUsd(owner, { now }),
    usedCreditsInWindow(owner, usageWindow),
    resolveOwnerCreditPriceUsd(owner),
    prisma.organization.findUnique({
      where: { id: membership.orgId },
      select: { _count: { select: { users: true } } },
    }),
  ]);

  return {
    balanceCredits: balance.balanceCredits,
    balanceUsd: balance.balanceUsd,
    creditPriceUsd,
    split: balance.split,
    ...RETIRED_GRANT_FIELDS,
    autoTopUp,
    monthlySpentUsd,
    ...usageFields(usageWindow, usedThisCycleCredits),
    // The auto-top-up spend meter stays on CALENDAR months — it is enforced
    // against `BillingAccount.autoTopUpMaxMonthlyUsd`, a genuinely monthly cap.
    monthlyResetAt: startOfNextMonthUtc(now).toISOString(),
    activeSource: 'canopy',
    udLinked: false,
    seatCount: org?._count.users ?? 0,
    // compat: retired per-seat allotment, kept for shipped clients.
    perSeatAllotmentCredits: 0,
  };
}
