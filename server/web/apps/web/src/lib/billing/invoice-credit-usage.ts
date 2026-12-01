// ---------------------------------------------------------------------------
// AI-credit activity for one invoice period — DETAIL PAGE ONLY.
//
// A single cycle can hold thousands of `USAGE` rows, so they are NEVER fetched:
// one grouped `$queryRaw` rides `@@index([userId, created_at])` /
// `@@index([organization_id, created_at])` and returns at most a handful of
// aggregate rows. `$queryRaw` is already idiomatic in `apps/web/src/lib`
// (`memory-explorer/facts-service.ts`, `portal/*`, `feed/*`).
//
// Isolated in its own module so the invoice service can be unit-tested without
// mocking this query, and this query can be tested without the service.
//
// AI CREDITS ARE PREPAID AND CREDITS-DENOMINATED. Nothing here produces a USD
// value, and the caller must never fold these numbers into the invoice money
// totals.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';

import { prisma } from '@/lib/prisma';

import {
  displayModelVersion,
  humanizeLedgerReason,
  isKnownLedgerReason,
  safeTransactionTypeLabel,
} from './ledger-reason-labels';
import { isUserOwner, type LedgerOwner } from './ledger-types';

/** One `(reason, modelVersion)` usage group inside the period. */
export interface InvoiceCreditUsageGroup {
  /**
   * Null-safe, collision-free React key. `reason` cannot contain `|`.
   *
   * CAN-2300 — embeds the RAW `reason`, and unlike {@link reason} it IS
   * rendered: `InvoiceDetailView` emits it as
   * `data-testid="invoice-credit-usage-{key}"`, so it reaches the served HTML.
   * See {@link reason} for why that is nonetheless safe.
   */
  key: string;
  /** Customer-safe display string from {@link creditUsageGroupLabel}. */
  label: string;
  /**
   * RAW `reason` column — grouping/analytics identity, NOT display copy.
   *
   * CAN-2300 — this and `key` are the only places the unsanitized reason
   * survives on this DTO. The safety argument is REACHABILITY, not
   * non-rendering (`key` is rendered into a `data-testid`): no free-text reason
   * can reach a `USAGE` row today. `shapeCreditActivity` only builds these
   * groups for `transaction_type === 'USAGE'`, and every writer of that type
   * uses a curated machine code — external `POST /refund` free text writes
   * `REFUND` and admin adjustments write `GRANT`, both of which fold into
   * `addedGroups` and are labeled off the transaction type instead.
   *
   * So the invariant to protect is "no writer puts operator text on a USAGE
   * row". If that ever changes, sanitize `reason`/`key` here — do not rely on
   * the consumer, and note that exposing an invoice API route would serialize
   * both fields verbatim.
   */
  reason: string;
  /**
   * Null for a model-less credit charge (compute time, deployments — a `reason`
   * with no model). The UI renders the model as a secondary detail that is
   * simply ABSENT when null, never a column with an em-dash placeholder.
   */
  modelVersion: string | null;
  entryCount: number;
  /** Positive magnitude of credits consumed. */
  creditsUsed: number;
}

/** Non-`USAGE` ledger activity, folded by transaction type. */
export interface InvoiceCreditAddedGroup {
  transactionType: string;
  label: string;
  entryCount: number;
  /** Signed: grants/purchases are positive, expirations negative. */
  creditsAdded: number;
}

/** Informational credit activity for one invoice period. Never USD. */
export interface InvoiceCreditActivity {
  usageGroups: InvoiceCreditUsageGroup[];
  totalUsedCredits: number;
  addedGroups: InvoiceCreditAddedGroup[];
  totalAddedCredits: number;
}

/** Labels for the non-`USAGE` transaction types folded into "credits added". */
const TRANSACTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  GRANT: 'Plan credits',
  DAILY_DRIP: 'Daily free credits',
  PURCHASE: 'Credit purchases',
  AUTO_TOP_UP: 'Automatic top-ups',
  REFUND: 'Refunds',
  EXPIRATION: 'Expired credits',
  GRANT_EXPIRATION: 'Expired plan credits',
  // Negative, like the expirations above: credits taken back because the
  // purchase that granted them was refunded or charged back. Labelled rather
  // than left to the fallback so the row never reads "Refund clawback", which
  // is internal vocabulary and, worse, easy to misread as money coming back TO
  // the customer.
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

/**
 * Group key for a usage row.
 *
 * `JSON.stringify` rather than a `|` join: `reason` is a free-form string column
 * with nothing enforcing a delimiter ban, so a reason containing the separator
 * would silently merge two distinct groups and sum their credits into one row.
 * The key is never displayed, so legibility buys nothing and correctness is free.
 */
export function creditUsageGroupKey(
  reason: string,
  modelVersion: string | null,
): string {
  return JSON.stringify([reason, modelVersion]);
}

/**
 * Label for a usage group: non-empty segments joined with ` · `, so a model-less
 * reason reads as the reason alone — NOT `<reason> · ` with a dangling
 * separator. Same `.filter()` shape as `describeLedgerEntry`.
 *
 * CAN-2300 — the invoice detail page is CUSTOMER-facing, so the reason segment
 * follows the same audience split `describeLedgerEntry` applies to the wallet:
 * a curated machine code humanizes verbatim, and anything else (operator free
 * text) degrades to the closed-enum transaction-type label instead of being
 * prettified into the customer's invoice. Only machine codes reach `USAGE`
 * today, so this closes the leak before a writer makes it reachable rather than
 * after.
 *
 * `transactionType` is `'USAGE'` at the only live call site —
 * `shapeCreditActivity` invokes this inside its `row.transaction_type ===
 * 'USAGE'` branch — so in practice the fallback resolves to `'AI usage'`. It is
 * threaded through rather than hardcoded so the helper expresses the general
 * rule and stays correct if the grouping ever covers another type; the
 * unknown-type unit case documents that contract, not a reachable invoice
 * state.
 */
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

/** One row of the grouped aggregate query. */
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

/**
 * Shape grouped aggregate rows into the DTO. `USAGE` rows become usage groups
 * keyed on `(reason, modelVersion)` with a POSITIVE magnitude; everything else
 * folds by `transaction_type` into "credits added".
 */
export function shapeCreditActivity(
  rows: readonly CreditActivityRow[],
): InvoiceCreditActivity {
  const usage = new Map<string, InvoiceCreditUsageGroup>();
  const added = new Map<string, InvoiceCreditAddedGroup>();

  for (const row of rows) {
    const credits = toNumber(row.total_credits);
    const entryCount = Number(row.entry_count) || 0;

    if (row.transaction_type === 'USAGE') {
      // `metadata->>'modelVersion'` yields SQL NULL when the key is absent, and
      // Postgres GROUP BY folds all NULLs into ONE group — a model-less reason
      // produces exactly one row, no fan-out.
      const modelVersion = row.model_version;
      const key = creditUsageGroupKey(row.reason, modelVersion);
      const existing = usage.get(key);
      // USAGE rows are negative; report the consumed magnitude.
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

/**
 * Grouped AI-credit activity for one invoice period. One aggregate query — never
 * a row fetch. `COUNT(*)::int` because a bigint will not serialize over JSON.
 */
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
