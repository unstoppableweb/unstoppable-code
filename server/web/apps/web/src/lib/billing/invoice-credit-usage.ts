import { Prisma } from '../../../generated/client';

import { prisma } from '@/lib/prisma';

import {
  displayModelVersion,
  humanizeLedgerReason,
  isKnownLedgerReason,
  safeTransactionTypeLabel,
} from './ledger-reason-labels';
import { isUserOwner, type LedgerOwner } from './ledger-types';

export interface InvoiceCreditUsageGroup {
  key: string;
  label: string;
  reason: string;
  modelVersion: string | null;
  entryCount: number;
  creditsUsed: number;
}

export interface InvoiceCreditAddedGroup {
  transactionType: string;
  label: string;
  entryCount: number;
  creditsAdded: number;
}

export interface InvoiceCreditActivity {
  usageGroups: InvoiceCreditUsageGroup[];
  totalUsedCredits: number;
  addedGroups: InvoiceCreditAddedGroup[];
  totalAddedCredits: number;
}

const TRANSACTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  GRANT: 'Plan credits',
  DAILY_DRIP: 'Daily free credits',
  PURCHASE: 'Credit purchases',
  AUTO_TOP_UP: 'Automatic top-ups',
  REFUND: 'Refunds',
  EXPIRATION: 'Expired credits',
  GRANT_EXPIRATION: 'Expired plan credits',
  REFUND_CLAWBACK: 'Reversed refunded credits',
};

function humanizeTransactionType(transactionType: string): string {
  const known = Object.hasOwn(TRANSACTION_TYPE_LABELS, transactionType)
    ? TRANSACTION_TYPE_LABELS[transactionType]
    : undefined;
  if (known !== undefined) {
    return known;
  }
  const spaced = transactionType.replace(/[_-]+/g, ' ').trim().toLowerCase();
  if (spaced === '') {
    return 'Credit adjustment';
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function creditUsageGroupKey(
  reason: string,
  modelVersion: string | null,
): string {
  return JSON.stringify([reason, modelVersion]);
}

export function creditUsageGroupLabel(
  reason: string,
  modelVersion: string | null,
  transactionType: string,
): string {
  const model = modelVersion ? displayModelVersion(modelVersion) : null;
  const reasonLabel = isKnownLedgerReason(reason)
    ? humanizeLedgerReason(reason)
    : safeTransactionTypeLabel(transactionType);
  return [reasonLabel, model]
    .filter(
      (segment): segment is string =>
        typeof segment === 'string' && segment.length > 0,
    )
    .join(' · ');
}

interface CreditActivityRow {
  transaction_type: string;
  reason: string;
  model_version: string | null;
  entry_count: number;
  total_credits: Prisma.Decimal | number | string | null;
}

function toNumber(value: Prisma.Decimal | number | string | null): number {
  if (value === null) {
    return 0;
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return value.toNumber();
}

function emptyActivity(): InvoiceCreditActivity {
  return {
    usageGroups: [],
    totalUsedCredits: 0,
    addedGroups: [],
    totalAddedCredits: 0,
  };
}

export function shapeCreditActivity(
  rows: readonly CreditActivityRow[],
): InvoiceCreditActivity {
  const usage = new Map<string, InvoiceCreditUsageGroup>();
  const added = new Map<string, InvoiceCreditAddedGroup>();

  for (const row of rows) {
    const credits = toNumber(row.total_credits);
    const entryCount = Number(row.entry_count) || 0;

    if (row.transaction_type === 'USAGE') {
      const modelVersion = row.model_version;
      const key = creditUsageGroupKey(row.reason, modelVersion);
      const existing = usage.get(key);
      const magnitude = credits < 0 ? -credits : credits;
      if (existing) {
        existing.entryCount += entryCount;
        existing.creditsUsed += magnitude;
        continue;
      }
      usage.set(key, {
        key,
        label: creditUsageGroupLabel(
          row.reason,
          modelVersion,
          row.transaction_type,
        ),
        reason: row.reason,
        modelVersion,
        entryCount,
        creditsUsed: magnitude,
      });
      continue;
    }

    const existing = added.get(row.transaction_type);
    if (existing) {
      existing.entryCount += entryCount;
      existing.creditsAdded += credits;
      continue;
    }
    added.set(row.transaction_type, {
      transactionType: row.transaction_type,
      label: humanizeTransactionType(row.transaction_type),
      entryCount,
      creditsAdded: credits,
    });
  }

  const usageGroups = [...usage.values()].sort(
    (a, b) => b.creditsUsed - a.creditsUsed,
  );
  const addedGroups = [...added.values()].sort(
    (a, b) => b.creditsAdded - a.creditsAdded,
  );

  return {
    usageGroups,
    totalUsedCredits: usageGroups.reduce(
      (sum, group) => sum + group.creditsUsed,
      0,
    ),
    addedGroups,
    totalAddedCredits: addedGroups.reduce(
      (sum, group) => sum + group.creditsAdded,
      0,
    ),
  };
}

export async function getInvoiceCreditActivity(
  owner: LedgerOwner,
  window: { start: Date; end: Date },
): Promise<InvoiceCreditActivity> {
  const ownerFilter = isUserOwner(owner)
    ? Prisma.sql`user_id = ${owner.userId}`
    : Prisma.sql`organization_id = ${owner.organizationId}`;

  const rows = await prisma.$queryRaw<CreditActivityRow[]>`
    SELECT transaction_type::text AS transaction_type,
           reason,
           metadata->>'modelVersion' AS model_version,
           COUNT(*)::int AS entry_count,
           SUM(amount_credits) AS total_credits
    FROM ai_credit_ledger_entries
    WHERE ${ownerFilter}
      AND created_at >= ${window.start}
      AND created_at < ${window.end}
    GROUP BY 1, 2, 3
  `;

  if (rows.length === 0) {
    return emptyActivity();
  }
  return shapeCreditActivity(rows);
}
