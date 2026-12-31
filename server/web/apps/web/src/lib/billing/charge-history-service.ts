import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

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
  strictCursor?: boolean;
}

export interface ChargeHistoryItem {
  id: string;
  kind: BillingChargeKind;
  status: BillingChargeStatus;
  amountUsd: number;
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
