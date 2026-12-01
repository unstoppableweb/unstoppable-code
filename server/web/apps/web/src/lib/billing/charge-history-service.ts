import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Charge history service (CAN-1027 / T9, plan section 5).
//
// Cursor-paged, read-only projection of an account's `BillingCharge` ledger for
// the account / team billing history panels. A missing `BillingAccount` returns
// an empty page (never 404), matching the confirmed graceful behavior. The
// table is append-only and empty until the charge processor lands (T7+), so an
// empty page is expected today.
//
// Personal history is scoped to the caller's own account. Org history is
// OWNER/ADMIN only (`canEditOrg`) — a MEMBER gets `TeamServiceError(403)`.
//
// Amounts are converted with `.toNumber()` and dates to ISO only at the DTO
// boundary.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { isCanonicalUuid } from '@/lib/uuid';

import type {
  BillingChargeKind,
  BillingChargeStatus,
} from '../../../generated/client';
import type {
  BillingChargeKind as DisplayChargeKind,
  BillingChargeStatus as DisplayChargeStatus,
} from '@canopy/ui-shared';

import { canEditOrg, TeamServiceError } from '../teams/team-permissions';
import { requireMembership } from '../teams/team-service';

// Compile-time guard: the human-readable label maps in
// `@canopy/ui-shared/billing-charge-display` mirror these Prisma enums by hand
// (ui-shared cannot import Prisma). If the two ever drift, `Assert<...>` is
// instantiated with `false` and fails the build, so a new
// `BillingChargeKind`/`BillingChargeStatus` value cannot ship without a matching
// label. On failure, add the value to the union + label map in
// `packages/ui-shared/src/lib/billing-charge-display.ts`.
type Assert<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _BillingChargeLabelGuard = [
  Assert<Equals<BillingChargeKind, DisplayChargeKind>>,
  Assert<Equals<BillingChargeStatus, DisplayChargeStatus>>,
];

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface ChargePageOpts {
  limit?: number;
  cursor?: string | null;
  /** Require a cursor owned by the requested billing account. */
  strictCursor?: boolean;
}

export interface ChargeHistoryItem {
  id: string; // charge externalId (opaque, also the paging cursor)
  kind: BillingChargeKind;
  status: BillingChargeStatus;
  amountUsd: number;
  /**
   * Σ of this charge's SUCCEEDED reversals (`refund-service.ts`). `0` for the
   * overwhelming majority of rows.
   *
   * Exposed because `status` alone cannot describe a PARTIAL refund: a charge
   * only flips to `REFUNDED` once reversals cover the full amount, so a
   * half-refunded charge stays `SUCCEEDED` and the transactions table would
   * report it as a plain "Succeeded" for its gross without this field.
   */
  amountRefundedUsd: number;
  currency: string;
  description: string | null;
  seatCount: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: string;
}

export interface ChargePage {
  charges: ChargeHistoryItem[];
  nextCursor: string | null;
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

/** Parse `limit` / `cursor` query params into `ChargePageOpts`. */
export function parseChargePageOpts(params: URLSearchParams): ChargePageOpts {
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

interface ChargeRow {
  externalId: string;
  kind: BillingChargeKind;
  status: BillingChargeStatus;
  amountUsd: { toNumber(): number };
  amountRefundedUsd: { toNumber(): number };
  currency: string;
  description: string | null;
  seatCount: number | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: Date;
}

function toChargeItem(row: ChargeRow): ChargeHistoryItem {
  return {
    id: row.externalId,
    kind: row.kind,
    status: row.status,
    amountUsd: row.amountUsd.toNumber(),
    amountRefundedUsd: row.amountRefundedUsd.toNumber(),
    currency: row.currency,
    description: row.description,
    seatCount: row.seatCount,
    periodStart: row.periodStart ? row.periodStart.toISOString() : null,
    periodEnd: row.periodEnd ? row.periodEnd.toISOString() : null,
    cardBrand: row.cardBrand,
    cardLast4: row.cardLast4,
    createdAt: row.createdAt.toISOString(),
  };
}

function emptyPage(): ChargePage {
  return { charges: [], nextCursor: null };
}

function readCursor(opts: ChargePageOpts): string | null {
  return opts.cursor && opts.cursor.trim() ? opts.cursor.trim() : null;
}

function validateStrictCursor(opts: ChargePageOpts): string | null {
  const cursor = readCursor(opts);
  if (
    opts.strictCursor === true &&
    cursor !== null &&
    !isCanonicalUuid(cursor)
  ) {
    throw new TeamServiceError(400, 'The billing history cursor is invalid.');
  }
  return cursor;
}

function assertCursorAccountExists(
  opts: ChargePageOpts,
  hasAccount: boolean,
): void {
  if (opts.strictCursor === true && readCursor(opts) !== null && !hasAccount) {
    throw new TeamServiceError(404, 'Billing history cursor not found.');
  }
}

async function loadCharges(
  billingAccountId: number,
  opts: ChargePageOpts,
): Promise<ChargePage> {
  const limit = clampLimit(opts.limit);
  const cursor = validateStrictCursor(opts);

  if (opts.strictCursor === true && cursor !== null) {
    const cursorRow = await prisma.billingCharge.findFirst({
      where: { billingAccountId, externalId: cursor },
      select: { externalId: true },
    });
    if (!cursorRow) {
      throw new TeamServiceError(404, 'Billing history cursor not found.');
    }
  }

  // take limit + 1 to detect a further page; uses @@index([billingAccountId, createdAt]).
  // Secondary `externalId` tiebreaker matches the unique paging cursor so pages stay
  // stable when multiple charges share the same (non-unique) createdAt timestamp.
  const rows = await prisma.billingCharge.findMany({
    where: { billingAccountId },
    orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { externalId: cursor }, skip: 1 } : {}),
    select: {
      externalId: true,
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
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.length > 0 ? page[page.length - 1] : undefined;

  return {
    charges: page.map(toChargeItem),
    nextCursor: hasMore && last ? last.externalId : null,
  };
}

/** Personal charge history for the caller's own billing account. */
export async function getUserChargeHistory(
  user: { id: number },
  opts: ChargePageOpts,
): Promise<ChargePage> {
  validateStrictCursor(opts);
  const account = await prisma.billingAccount.findUnique({
    where: { userId: user.id },
    select: { id: true },
  });
  if (!account) {
    assertCursorAccountExists(opts, false);
    return emptyPage();
  }
  return loadCharges(account.id, opts);
}

/**
 * Org charge history. OWNER/ADMIN only: `requireMembership` throws
 * `TeamServiceError(404)` for non-members, and a MEMBER is rejected with
 * `TeamServiceError(403)`.
 */
export async function getOrgChargeHistory(
  actor: { id: number },
  orgExternalId: string,
  opts: ChargePageOpts,
): Promise<ChargePage> {
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view billing history for this organization',
    );
  }
  validateStrictCursor(opts);
  const account = await prisma.billingAccount.findUnique({
    where: { organizationId: membership.orgId },
    select: { id: true },
  });
  if (!account) {
    assertCursorAccountExists(opts, false);
    return emptyPage();
  }
  return loadCharges(account.id, opts);
}
