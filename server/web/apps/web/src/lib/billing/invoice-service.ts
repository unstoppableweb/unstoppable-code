import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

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

const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 24;

const CONTENT_MONTH_HORIZON_MONTHS = 60;

function contentMonthFloor(now: Date): Date {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth() - CONTENT_MONTH_HORIZON_MONTHS,
      1,
    ),
  );
}

const INVOICED_CHARGE_STATUSES: BillingChargeStatus[] = [
  'SUCCEEDED',
  'REFUNDED',
];

export interface InvoicePageOpts {
  limit?: number;
  cursor?: string | null;
  strictCursor?: boolean;
  now?: Date;
}

export interface InvoiceListItem {
  id: string;
  number: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: InvoiceStatus;
  isCurrent: boolean;
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd: number;
  lineItemCount: number;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoicePage {
  invoices: InvoiceListItem[];
  nextCursor: string | null;
}

export interface InvoiceLineItem {
  id: string;
  kind: string;
  status: string;
  description: string | null;
  quantity: number | null;
  unitPriceUsd: number | null;
  amountUsd: number;
  amountRefundedUsd: number;
  servicePeriodStart: string | null;
  servicePeriodEnd: string | null;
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
  taxUsd: number;
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd: number;
  credits: InvoiceCreditActivity;
}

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

async function loadContentMonths(
  billingAccountId: number,
  owner: LedgerOwner,
  since: Date,
): Promise<Date[]> {
  const ownerFilter = isUserOwner(owner)
    ? Prisma.sql`user_id = ${owner.userId}`
    : Prisma.sql`organization_id = ${owner.organizationId}`;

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

function summarizeCharges(charges: readonly InvoiceChargeRow[]): WindowTotals {
  let paid = 0;
  let refunded = 0;
  let currency = 'usd';
  let cardBrand: string | null = null;
  let cardLast4: string | null = null;

  for (const charge of charges) {
    const amount = charge.amountUsd.toNumber();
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
    taxUsd: 0,
    totalUsd: totals.totalUsd,
    amountPaidUsd: totals.amountPaidUsd,
    amountRefundedUsd: totals.amountRefundedUsd,
    credits,
  };
}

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
