import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Invoice read service — billing periods derived at read time.
//
// There is NO `BillingInvoice` table, no `stripe.invoices.*`, and no `invoice.*`
// webhook: an invoice is a projection over the cycle bounds already materialized
// on `BillingCharge.periodStart`/`periodEnd`. No schema change, no migration.
//
// Follows `charge-history-service.ts` — the canonical paged billing read: a
// `getUser*` / `getOrg*` pair, org gated by `requireMembership` then `canEditOrg`
// else `TeamServiceError(403)`, a missing `BillingAccount` returning an empty
// page rather than a 404, and `Decimal.toNumber()` / `Date.toISOString()` only at
// the DTO boundary.
//
// Org invoice access is OWNER/ADMIN (mirroring charge history) rather than the
// any-member summary rule — invoices are financial documents.
//
// Window derivation lives in the pure, clock-free `invoice-cycles.ts`: UTC
// calendar months, plus the historical subscription renewal windows so every
// invoice id minted before subscriptions were retired still resolves.
// ---------------------------------------------------------------------------

import {
  formatInvoiceNumber,
  type InvoiceStatus,
} from '@canopy/ui-shared/lib/invoice-display';

import { prisma } from '@/lib/prisma';

import {
  getInvoiceCreditActivity,
  type InvoiceCreditActivity,
} from './invoice-credit-usage';
import {
  buildInvoiceWindows,
  chargeFallsInWindow,
  invoiceStatusFor,
  isSameUtcDay,
  parseInvoiceWindowId,
  type InvoiceWindow,
  type RenewalCycleBound,
} from './invoice-cycles';
import { isUserOwner, type LedgerOwner } from './ledger-types';
import { Prisma } from '../../../generated/client';
import type { BillingChargeStatus } from '../../../generated/client';
import { canEditOrg, TeamServiceError } from '../teams/team-permissions';
import { requireMembership } from '../teams/team-service';

/** Three rows = the last three billing periods, the newest of them in progress. */
const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 24;

/**
 * How far back the calendar-month fallback scans for content.
 *
 * Bounds the `loadContentMonths` index range (see the query for why that
 * matters). Five years is deliberately far past both `MAX_LIMIT` and the age of
 * any real account, so it is a scan ceiling rather than a product limit — but it
 * IS a limit: a credit-only month older than this stops producing an invoice
 * row. Renewal windows are unaffected; they come from `loadRenewalBounds`, which
 * aggregates a far smaller, already-indexed set.
 */
const CONTENT_MONTH_HORIZON_MONTHS = 60;

/** UTC month start `CONTENT_MONTH_HORIZON_MONTHS` before `now`. */
function contentMonthFloor(now: Date): Date {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth() - CONTENT_MONTH_HORIZON_MONTHS,
      1,
    ),
  );
}

/**
 * Only SUCCEEDED and REFUNDED charges appear on an invoice (product decision):
 * a period holding nothing but FAILED charges produces no invoice at all.
 */
const INVOICED_CHARGE_STATUSES: BillingChargeStatus[] = [
  'SUCCEEDED',
  'REFUNDED',
];

export interface InvoicePageOpts {
  limit?: number;
  /**
   * The ISO instant of the last returned window's start. Opaque to the client,
   * and deliberately NOT the same string as the invoice id (`YYYY-MM-DD`): the
   * id must be legible and shareable, the cursor exact.
   */
  cursor?: string | null;
  /**
   * When true, require the cursor to name an exact window for this owner.
   * Browser routes retain their historical best-effort cursor behavior.
   */
  strictCursor?: boolean;
  /** Injected clock for tests. */
  now?: Date;
}

/** One invoice row in the list. */
export interface InvoiceListItem {
  /** `YYYY-MM-DD` (UTC) — the URL segment. */
  id: string;
  /** `INV-YYYYMMDD` — a derived display string. No column, no index. */
  number: string;
  /** ISO = the window start. */
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: InvoiceStatus;
  /**
   * The in-progress period. Carried separately from `InvoiceStatus` so the UI
   * can preserve the `Current` marker while also explaining that payment is
   * due when an overdue renewal has not settled.
   */
  isCurrent: boolean;
  /** Gross billed: `amountPaidUsd + amountRefundedUsd`. */
  totalUsd: number;
  /** Σ of each charge's un-reversed remainder (partial-refund accurate). */
  amountPaidUsd: number;
  /** Σ of each charge's `amountRefundedUsd`. */
  amountRefundedUsd: number;
  lineItemCount: number;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoicePage {
  invoices: InvoiceListItem[];
  nextCursor: string | null;
}

/** One charge rendered as an invoice line item. */
export interface InvoiceLineItem {
  /** Charge `externalId`. */
  id: string;
  /** Widened Prisma enums — the UI maps them through the shared label helpers. */
  kind: string;
  status: string;
  description: string | null;
  /** `seatCount`. */
  quantity: number | null;
  /** `amountUsd / seatCount`, null when it does not divide evenly to 2dp. */
  unitPriceUsd: number | null;
  amountUsd: number;
  /**
   * Σ of this charge's SUCCEEDED reversals. `amountUsd` stays GROSS so the line
   * items keep summing to `subtotalUsd`; the reversal is disclosed per line and
   * settled in the document totals, never by shrinking a line in place.
   */
  amountRefundedUsd: number;
  servicePeriodStart: string | null;
  servicePeriodEnd: string | null;
  /** `createdAt` — the one date the UI formats LOCALLY, matching Transactions. */
  chargedAt: string;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoiceBillTo {
  kind: 'user' | 'organization';
  name: string;
  email: string | null;
}

export interface InvoiceDetail {
  id: string;
  number: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: InvoiceStatus;
  isCurrent: boolean;
  billTo: InvoiceBillTo;
  lineItems: InvoiceLineItem[];
  subtotalUsd: number;
  /** Literal 0 — Canopy collects no tax today. */
  taxUsd: number;
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd: number;
  /**
   * Informational ONLY. AI credits are prepaid and credits-denominated; these
   * numbers are NEVER folded into the USD totals above and carry no USD
   * equivalent.
   */
  credits: InvoiceCreditActivity;
}

/** Clamp a caller `limit` to `[1, MAX_LIMIT]`, defaulting when absent/invalid. */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIMIT;
  }
  const int = Math.floor(limit);
  if (int < 1) {
    return 1;
  }
  if (int > MAX_LIMIT) {
    return MAX_LIMIT;
  }
  return int;
}

/** Parse `limit` / `cursor` query params into `InvoicePageOpts`. */
export function parseInvoicePageOpts(params: URLSearchParams): InvoicePageOpts {
  const limitRaw = params.get('limit');
  const cursor = params.get('cursor');
  const parsedLimit = limitRaw !== null ? Number(limitRaw) : undefined;
  return {
    limit:
      parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? parsedLimit
        : undefined,
    cursor: cursor ?? undefined,
  };
}

/** The charge columns every invoice projection needs. */
const CHARGE_SELECT = {
  externalId: true,
  billingSubscriptionId: true,
  kind: true,
  status: true,
  amountUsd: true,
  amountRefundedUsd: true,
  currency: true,
  description: true,
  seatCount: true,
  periodStart: true,
  periodEnd: true,
  cardBrand: true,
  cardLast4: true,
  createdAt: true,
} as const;

interface InvoiceChargeRow {
  externalId: string;
  billingSubscriptionId: number | null;
  kind: string;
  status: string;
  amountUsd: Prisma.Decimal;
  amountRefundedUsd: Prisma.Decimal;
  currency: string;
  description: string | null;
  seatCount: number | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: Date;
}

function emptyPage(): InvoicePage {
  return { invoices: [], nextCursor: null };
}

function hasCursor(opts: InvoicePageOpts): boolean {
  return typeof opts.cursor === 'string' && opts.cursor.trim().length > 0;
}

function assertCursorOwnerExists(
  opts: InvoicePageOpts,
  hasAccount: boolean,
): void {
  if (opts.strictCursor === true && hasCursor(opts) && !hasAccount) {
    throw new TeamServiceError(404, 'Invoice cursor not found.');
  }
}

/**
 * Distinct `SUBSCRIPTION_RENEWAL` cycle starts with their max known end — one
 * index-backed aggregate, bounded by months since account creation (tens).
 */
async function loadRenewalBounds(
  billingAccountId: number,
): Promise<RenewalCycleBound[]> {
  const groups = await prisma.billingCharge.groupBy({
    by: ['periodStart'],
    where: {
      billingAccountId,
      kind: 'SUBSCRIPTION_RENEWAL',
      status: { in: INVOICED_CHARGE_STATUSES },
      periodStart: { not: null },
    },
    _max: { periodEnd: true },
    orderBy: { periodStart: 'desc' },
  });

  const bounds: RenewalCycleBound[] = [];
  for (const group of groups) {
    if (group.periodStart === null) {
      continue;
    }
    bounds.push({
      periodStart: group.periodStart,
      periodEnd: group._max?.periodEnd ?? null,
    });
  }
  return bounds;
}

/**
 * UTC months that hold real content (a charge or a credit-ledger entry), for the
 * calendar-month fallback. `AT TIME ZONE 'UTC'` on both sides pins the
 * truncation to UTC regardless of the session timezone.
 */
async function loadContentMonths(
  billingAccountId: number,
  owner: LedgerOwner,
  since: Date,
): Promise<Date[]> {
  const ownerFilter = isUserOwner(owner)
    ? Prisma.sql`user_id = ${owner.userId}`
    : Prisma.sql`organization_id = ${owner.organizationId}`;

  // The `created_at >= ${since}` floor is load-bearing, not cosmetic. Postgres
  // has no loose index scan, so an unbounded `SELECT DISTINCT date_trunc(...)`
  // degrades to a full scan of every ledger row the owner has ever written —
  // and this runs on EVERY invoices-list load and EVERY invoice-detail load. The
  // floor keeps it a bounded index range. See `CONTENT_MONTH_HORIZON_MONTHS`.
  const rows = await prisma.$queryRaw<Array<{ month: Date }>>`
    SELECT DISTINCT date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month
    FROM billing_charges
    WHERE billing_account_id = ${billingAccountId}
      AND status IN ('SUCCEEDED', 'REFUNDED')
      AND created_at >= ${since}
    UNION
    SELECT DISTINCT date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month
    FROM ai_credit_ledger_entries
    WHERE ${ownerFilter}
      AND created_at >= ${since}
  `;

  const months: Date[] = [];
  for (const row of rows) {
    if (row.month instanceof Date) {
      months.push(row.month);
      continue;
    }
    const ms = Date.parse(String(row.month));
    if (!Number.isNaN(ms)) {
      months.push(new Date(ms));
    }
  }
  return months;
}

/** The full descending window list for an account. */
async function loadWindows(
  billingAccountId: number,
  owner: LedgerOwner,
  now: Date,
): Promise<InvoiceWindow[]> {
  const [renewalBounds, contentMonths] = await Promise.all([
    loadRenewalBounds(billingAccountId),
    loadContentMonths(billingAccountId, owner, contentMonthFloor(now)),
  ]);
  return buildInvoiceWindows({ renewalBounds, contentMonths, now });
}

/** Charges falling anywhere inside `[spanStart, spanEnd)` by bucketing instant. */
async function loadChargesInSpan(
  billingAccountId: number,
  spanStart: Date,
  spanEnd: Date,
): Promise<InvoiceChargeRow[]> {
  return prisma.billingCharge.findMany({
    where: {
      billingAccountId,
      status: { in: INVOICED_CHARGE_STATUSES },
      OR: [
        { periodStart: { gte: spanStart, lt: spanEnd } },
        { periodStart: null, createdAt: { gte: spanStart, lt: spanEnd } },
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { externalId: 'asc' }],
    select: CHARGE_SELECT,
  });
}

interface WindowTotals {
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd: number;
  currency: string;
  cardBrand: string | null;
  cardLast4: string | null;
  status: InvoiceStatus;
}

/**
 * Gross vs paid vs refunded, never double counted, and PARTIAL-REFUND accurate:
 * each charge contributes its own `amountRefundedUsd` to `refunded` and the
 * remainder to `paid`, so `totalUsd` (= paid + refunded) is still the gross
 * billed. Bucketing a whole charge by status alone would make a partial refund
 * all-or-nothing.
 *
 * ON `currency`: every Canopy charge is created in USD (see `charge-service.ts`
 * / the Stripe PI creation path), and the amount columns are `*Usd`-denominated
 * throughout, so the renderer's unconditional `$` is correct today and the
 * "last charge wins" reduction below can only ever observe `'usd'`. The field is
 * carried on the DTO as provenance from the charge rows, NOT as a promise that
 * the renderer localizes currency. If Canopy ever bills a second currency, the
 * amounts must stop being USD-typed and `formatUsd` must become
 * currency-driven — this reduction is not the piece to fix in isolation.
 */
function summarizeCharges(charges: readonly InvoiceChargeRow[]): WindowTotals {
  let paid = 0;
  let refunded = 0;
  let currency = 'usd';
  let cardBrand: string | null = null;
  let cardLast4: string | null = null;

  for (const charge of charges) {
    const amount = charge.amountUsd.toNumber();
    // Clamped: a reversal can never take more than the charge collected, so an
    // over-refund cannot drive `paid` negative on a financial document.
    const chargeRefunded = Math.min(
      charge.amountRefundedUsd.toNumber(),
      amount,
    );
    refunded += chargeRefunded;
    paid += amount - chargeRefunded;
    currency = charge.currency;
    if (charge.cardLast4 !== null) {
      cardBrand = charge.cardBrand;
      cardLast4 = charge.cardLast4;
    }
  }

  return {
    totalUsd: paid + refunded,
    amountPaidUsd: paid,
    amountRefundedUsd: refunded,
    currency,
    cardBrand,
    cardLast4,
    status: invoiceStatusFor(
      charges.map((charge) => ({
        kind: charge.kind,
        status: charge.status,
        amountRefundedUsd: charge.amountRefundedUsd.toNumber(),
        amountUsd: charge.amountUsd.toNumber(),
      })),
    ),
  };
}

/**
 * `amountUsd / seatCount`, or null when the division does not land exactly on a
 * 2dp unit price (better absent than subtly wrong on a financial document).
 */
function unitPriceUsdFor(
  amountUsd: number,
  seatCount: number | null,
): number | null {
  if (seatCount === null || seatCount <= 0) {
    return null;
  }
  const rounded = Math.round((amountUsd / seatCount) * 100) / 100;
  return Math.abs(rounded * seatCount - amountUsd) < 1e-9 ? rounded : null;
}

function toLineItem(charge: InvoiceChargeRow): InvoiceLineItem {
  const amountUsd = charge.amountUsd.toNumber();
  return {
    id: charge.externalId,
    kind: charge.kind,
    status: charge.status,
    description: charge.description,
    quantity: charge.seatCount,
    unitPriceUsd: unitPriceUsdFor(amountUsd, charge.seatCount),
    amountUsd,
    // Clamped for the same reason `summarizeCharges` clamps: a reversal can
    // never take back more than the charge collected, and a line claiming
    // otherwise would not reconcile against the document totals.
    amountRefundedUsd: Math.min(charge.amountRefundedUsd.toNumber(), amountUsd),
    servicePeriodStart: charge.periodStart?.toISOString() ?? null,
    servicePeriodEnd: charge.periodEnd?.toISOString() ?? null,
    chargedAt: charge.createdAt.toISOString(),
    cardBrand: charge.cardBrand,
    cardLast4: charge.cardLast4,
  };
}

function toListItem(
  window: InvoiceWindow,
  charges: readonly InvoiceChargeRow[],
): InvoiceListItem {
  const issuedAt = window.start.toISOString();
  const totals = summarizeCharges(charges);
  return {
    id: window.id,
    number: formatInvoiceNumber(issuedAt),
    issuedAt,
    periodStart: issuedAt,
    periodEnd: window.end.toISOString(),
    currency: totals.currency,
    status: totals.status,
    isCurrent: window.isCurrent,
    totalUsd: totals.totalUsd,
    amountPaidUsd: totals.amountPaidUsd,
    amountRefundedUsd: totals.amountRefundedUsd,
    lineItemCount: charges.length,
    cardBrand: totals.cardBrand,
    cardLast4: totals.cardLast4,
  };
}

/**
 * Page the descending window list. The current window is simply its newest
 * entry, so it occupies the first slot of page 1 with no special-casing, and it
 * is never returned again on a later page (the cursor walk is strictly older).
 * The walk terminates by construction — it enumerates real boundaries and never
 * synthesizes forward.
 */
function sliceWindows(
  windows: readonly InvoiceWindow[],
  opts: InvoicePageOpts,
): { page: InvoiceWindow[]; nextCursor: string | null } {
  const limit = clampLimit(opts.limit);
  const strictCursor = opts.strictCursor === true;
  const cursorRaw =
    opts.cursor && opts.cursor.trim() ? opts.cursor.trim() : null;

  let startIndex = 0;
  if (cursorRaw !== null) {
    const cursorMs = Date.parse(cursorRaw);
    if (Number.isNaN(cursorMs)) {
      if (strictCursor) {
        throw new TeamServiceError(400, 'The invoice cursor is invalid.');
      }
      return { page: [], nextCursor: null };
    }
    if (strictCursor && new Date(cursorMs).toISOString() !== cursorRaw) {
      throw new TeamServiceError(400, 'The invoice cursor is invalid.');
    }
    const found = strictCursor
      ? windows.findIndex((window) => window.start.getTime() === cursorMs)
      : windows.findIndex((window) => window.start.getTime() < cursorMs);
    if (found < 0) {
      if (strictCursor) {
        throw new TeamServiceError(404, 'Invoice cursor not found.');
      }
      return { page: [], nextCursor: null };
    }
    startIndex = strictCursor ? found + 1 : found;
  }

  const page = windows.slice(startIndex, startIndex + limit);
  const hasMore = windows.length > startIndex + limit;
  const last = page.length > 0 ? page[page.length - 1] : undefined;
  return {
    page,
    nextCursor: hasMore && last ? last.start.toISOString() : null,
  };
}

async function loadInvoicePage(
  billingAccountId: number,
  owner: LedgerOwner,
  opts: InvoicePageOpts,
): Promise<InvoicePage> {
  const now = opts.now ?? new Date();
  const windows = await loadWindows(billingAccountId, owner, now);
  const { page, nextCursor } = sliceWindows(windows, opts);
  if (page.length === 0) {
    return { invoices: [], nextCursor: null };
  }

  // One charge fetch over the whole page span; bucketing happens in memory.
  const spanStart = page[page.length - 1].start;
  const spanEnd = page[0].end;
  const charges = await loadChargesInSpan(billingAccountId, spanStart, spanEnd);

  const invoices = page.map((window) =>
    toListItem(
      window,
      charges.filter((charge) => chargeFallsInWindow(charge, window)),
    ),
  );
  return { invoices, nextCursor };
}

async function loadInvoiceDetail(
  billingAccountId: number,
  owner: LedgerOwner,
  billTo: InvoiceBillTo,
  invoiceId: string,
  now: Date,
): Promise<InvoiceDetail | null> {
  const parsed = parseInvoiceWindowId(invoiceId);
  if (parsed === null) {
    return null;
  }
  const windows = await loadWindows(billingAccountId, owner, now);
  const window = windows.find((candidate) =>
    isSameUtcDay(candidate.start, parsed),
  );
  if (!window) {
    return null;
  }

  const [spanCharges, credits] = await Promise.all([
    loadChargesInSpan(billingAccountId, window.start, window.end),
    getInvoiceCreditActivity(owner, { start: window.start, end: window.end }),
  ]);
  const charges = spanCharges.filter((charge) =>
    chargeFallsInWindow(charge, window),
  );

  const totals = summarizeCharges(charges);
  const issuedAt = window.start.toISOString();
  return {
    id: window.id,
    number: formatInvoiceNumber(issuedAt),
    issuedAt,
    periodStart: issuedAt,
    periodEnd: window.end.toISOString(),
    currency: totals.currency,
    status: totals.status,
    isCurrent: window.isCurrent,
    billTo,
    lineItems: charges.map(toLineItem),
    subtotalUsd: totals.totalUsd,
    // Canopy collects no tax today; the row exists so the totals block reads
    // like a real invoice document.
    taxUsd: 0,
    totalUsd: totals.totalUsd,
    amountPaidUsd: totals.amountPaidUsd,
    amountRefundedUsd: totals.amountRefundedUsd,
    credits,
  };
}

/* -------------------------------------------------------------------------- */
/* Personal                                                                   */
/* -------------------------------------------------------------------------- */

/** Personal invoices for the caller's own billing account. */
export async function getUserInvoices(
  user: { id: number },
  opts: InvoicePageOpts,
): Promise<InvoicePage> {
  const account = await prisma.billingAccount.findUnique({
    where: { userId: user.id },
    select: { id: true },
  });
  if (!account) {
    assertCursorOwnerExists(opts, false);
    return emptyPage();
  }
  return loadInvoicePage(account.id, { userId: user.id }, opts);
}

/** One personal invoice by its `YYYY-MM-DD` id. Unknown/malformed id → null. */
export async function getUserInvoice(
  user: { id: number },
  invoiceId: string,
  opts?: { now?: Date },
): Promise<InvoiceDetail | null> {
  const now = opts?.now ?? new Date();
  const [account, profile] = await Promise.all([
    prisma.billingAccount.findUnique({
      where: { userId: user.id },
      select: { id: true },
    }),
    prisma.user.findUnique({
      where: { id: user.id },
      select: { name: true, email: true },
    }),
  ]);
  if (!account || !profile) {
    return null;
  }
  return loadInvoiceDetail(
    account.id,
    { userId: user.id },
    { kind: 'user', name: profile.name, email: profile.email },
    invoiceId,
    now,
  );
}

/* -------------------------------------------------------------------------- */
/* Organization (OWNER/ADMIN only)                                            */
/* -------------------------------------------------------------------------- */

async function requireOrgInvoiceAccess(
  actor: { id: number },
  orgExternalId: string,
): Promise<{ orgId: number }> {
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view invoices for this organization',
    );
  }
  return { orgId: membership.orgId };
}

/**
 * Org invoices. `requireMembership` throws `TeamServiceError(404)` for
 * non-members; a MEMBER is rejected with `TeamServiceError(403)`.
 */
export async function getOrgInvoices(
  actor: { id: number },
  orgExternalId: string,
  opts: InvoicePageOpts,
): Promise<InvoicePage> {
  const { orgId } = await requireOrgInvoiceAccess(actor, orgExternalId);
  const account = await prisma.billingAccount.findUnique({
    where: { organizationId: orgId },
    select: { id: true },
  });
  if (!account) {
    assertCursorOwnerExists(opts, false);
    return emptyPage();
  }
  return loadInvoicePage(account.id, { organizationId: orgId }, opts);
}

/** One org invoice by its `YYYY-MM-DD` id. Unknown/malformed id → null. */
export async function getOrgInvoice(
  actor: { id: number },
  orgExternalId: string,
  invoiceId: string,
  opts?: { now?: Date },
): Promise<InvoiceDetail | null> {
  const { orgId } = await requireOrgInvoiceAccess(actor, orgExternalId);
  const [account, org] = await Promise.all([
    prisma.billingAccount.findUnique({
      where: { organizationId: orgId },
      select: { id: true },
    }),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { name: true },
    }),
  ]);
  if (!account || !org) {
    return null;
  }
  return loadInvoiceDetail(
    account.id,
    { organizationId: orgId },
    { kind: 'organization', name: org.name, email: null },
    invoiceId,
    opts?.now ?? new Date(),
  );
}
