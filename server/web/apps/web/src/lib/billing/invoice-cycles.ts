// ---------------------------------------------------------------------------
// Invoice window derivation — PURE. No DB, no clock, no Prisma.
//
// An invoice is one UTC CALENDAR MONTH. There is no `BillingInvoice` table:
// invoices are derived at read time from the charge and ledger rows.
//
// HISTORICAL RENEWAL WINDOWS: before subscriptions were retired, an invoice was
// one billing cycle, time-boxed by the subscription's anchor date (subscribed
// on the 7th → cycles ran 7th→7th), and its `YYYY-MM-DD` id is a shareable
// URL. Those windows are still rebuilt from the cycle bounds persisted on the
// renewal charge rows (`BillingCharge.periodStart`/`periodEnd`), so every id
// minted for a renewal window keeps resolving to the same dates. Time outside
// those windows is carved into UTC calendar months, or the uncovered part of
// one, so the list stays a partition: every charge and ledger row lands on
// exactly one invoice. `addMonthsClamped` survives here for exactly one job:
// the +1 month fallback end of the newest renewal window when its charge
// carries no `periodEnd`.
// ---------------------------------------------------------------------------

import type { InvoiceStatus } from '@canopy/ui-shared/lib/invoice-display';

import { addMonthsClamped, anchorDayOf } from './billing-period';

/** `YYYY-MM-DD` — the shareable invoice id / URL segment. */
const INVOICE_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** One distinct `SUBSCRIPTION_RENEWAL` cycle start, with its max known end. */
export interface RenewalCycleBound {
  periodStart: Date;
  periodEnd: Date | null;
}

/** One derived billing window. Half-open: `[start, end)`. */
export interface InvoiceWindow {
  /** `YYYY-MM-DD` (UTC) — the URL segment. */
  id: string;
  start: Date;
  end: Date;
  /** True on exactly one window: the in-progress period. */
  isCurrent: boolean;
}

/** Format a window start as its `YYYY-MM-DD` (UTC) invoice id. */
export function formatInvoiceWindowId(start: Date): string {
  const year = String(start.getUTCFullYear()).padStart(4, '0');
  const month = String(start.getUTCMonth() + 1).padStart(2, '0');
  const day = String(start.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parse a `YYYY-MM-DD` invoice id into its UTC midnight instant, or null when
 * the id is malformed (`2026-13-99`), path-ish (`../../etc`), or empty. The
 * round-trip check rejects anything a lenient parser might roll forward.
 */
export function parseInvoiceWindowId(id: string): Date | null {
  if (!INVOICE_ID_PATTERN.test(id)) {
    return null;
  }
  const ms = Date.parse(`${id}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    return null;
  }
  const parsed = new Date(ms);
  return formatInvoiceWindowId(parsed) === id ? parsed : null;
}

/** Whether two instants land on the same UTC calendar day. */
export function isSameUtcDay(a: Date, b: Date): boolean {
  return formatInvoiceWindowId(a) === formatInvoiceWindowId(b);
}

/** UTC start of the calendar month containing `date`. */
export function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

/** UTC start of the calendar month AFTER the one containing `date`. */
export function startOfNextUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/** Collapse renewal starts that share a UTC calendar day into one window. */
function collapseByUtcDay(
  bounds: readonly RenewalCycleBound[],
): RenewalCycleBound[] {
  const byDay = new Map<string, RenewalCycleBound>();
  for (const bound of bounds) {
    const key = formatInvoiceWindowId(bound.periodStart);
    const existing = byDay.get(key);
    if (!existing) {
      byDay.set(key, {
        periodStart: bound.periodStart,
        periodEnd: bound.periodEnd,
      });
      continue;
    }
    // Two products renewing the same day = ONE statement with two line items.
    if (bound.periodStart < existing.periodStart) {
      existing.periodStart = bound.periodStart;
    }
    if (
      bound.periodEnd !== null &&
      (existing.periodEnd === null || bound.periodEnd > existing.periodEnd)
    ) {
      existing.periodEnd = bound.periodEnd;
    }
  }
  return [...byDay.values()].sort(
    (a, b) => b.periodStart.getTime() - a.periodStart.getTime(),
  );
}

/** A half-open `[start, end)` span, used while carving up coverage. */
interface Span {
  start: Date;
  end: Date;
}

/**
 * Subtract `covered` from `[start, end)` and return the uncovered gaps, in
 * ascending order.
 *
 * This is what keeps the window list a true PARTITION of time: a calendar month
 * that only PARTIALLY overlaps a renewal cycle contributes its uncovered
 * remainder rather than being dropped whole, so a charge sitting in the gap
 * between a month start and a mid-month cycle anchor still lands on exactly one
 * invoice instead of vanishing.
 */
function subtractCovered(
  start: Date,
  end: Date,
  covered: readonly Span[],
): Span[] {
  const overlapping = covered
    .filter((span) => span.start < end && span.end > start)
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  const gaps: Span[] = [];
  let cursor = start;
  for (const span of overlapping) {
    if (span.start > cursor) {
      gaps.push({ start: cursor, end: span.start });
    }
    if (span.end > cursor) {
      cursor = span.end;
    }
    if (cursor >= end) {
      return gaps;
    }
  }
  if (cursor < end) {
    gaps.push({ start: cursor, end });
  }
  return gaps;
}

/**
 * Build the full descending list of invoice windows for an account.
 *
 *  1. HISTORICAL RENEWAL WINDOWS from the distinct `period_start` values of
 *     succeeded / refunded `SUBSCRIPTION_RENEWAL` charges. Window *i* =
 *     `[starts[i], starts[i-1])`; the newest window's end is the max known
 *     `periodEnd`, falling back to one anchor-clamped month past its start.
 *     Contiguous and non-overlapping by construction, and unchanged from when
 *     they were minted, so their ids keep resolving.
 *  2. THE CURRENT WINDOW IS ALWAYS REPRESENTED, exempt from rule 3's "must
 *     contain content" condition, so a brand-new account has a row before its
 *     first charge or ledger entry lands. It is the UTC calendar month holding
 *     `now`. When a renewal window still contains `now`, that window is MARKED
 *     `isCurrent` instead of a second, overlapping row being appended; when one
 *     ended earlier this month, the current window starts where it ended.
 *  3. CALENDAR-MONTH FALLBACK for months with real content that rules 1–2 do not
 *     already cover. Only the UNCOVERED SUB-RANGES of such a month are emitted,
 *     so a month that a renewal window partly covers contributes its remainder.
 *
 * TOGETHER THESE MAINTAIN THE INVARIANT THE WHOLE FEATURE RESTS ON: the emitted
 * windows never overlap, so a charge is never counted on two invoices, and a
 * content month is never dropped whole, so a charge is never counted on none.
 *
 * `contentMonths` may be in any order and may contain months already covered by
 * a renewal window; both are handled here.
 */
export function buildInvoiceWindows(input: {
  renewalBounds: readonly RenewalCycleBound[];
  contentMonths: readonly Date[];
  /** The instant that decides which window is in progress. */
  now: Date;
}): InvoiceWindow[] {
  const collapsed = collapseByUtcDay(input.renewalBounds);

  // 1. Renewal windows, newest first.
  const windows: InvoiceWindow[] = collapsed.map((cycle, index) => {
    const newer = index === 0 ? null : collapsed[index - 1];
    const end = newer
      ? newer.periodStart
      : (cycle.periodEnd ??
        addMonthsClamped(cycle.periodStart, 1, anchorDayOf(cycle.periodStart)));
    return {
      id: formatInvoiceWindowId(cycle.periodStart),
      start: cycle.periodStart,
      end,
      isCurrent: false,
    };
  });

  // 2. The current window — resolved BEFORE the calendar-month fallback so that
  // fallback subtracts it too.
  const { now } = input;
  const monthStart = startOfUtcMonth(now);

  // A renewal window anchored on the 1st matches the month start by day; it is
  // the open period only while it has not ended. Day equality alone carries no
  // recency guarantee.
  const sameDay = windows.find(
    (window) => isSameUtcDay(window.start, monthStart) && window.end > now,
  );
  // Otherwise the open period is whichever renewal window contains `now`
  // (e.g. a Jul 7 – Aug 7 cycle viewed on Jul 20).
  const openWindow =
    sameDay ??
    windows.find((window) => window.start <= now && window.end > now);
  if (openWindow) {
    openWindow.isCurrent = true;
  } else {
    // No window contains `now`, so synthesize the open period AROUND it without
    // rewriting any renewal window's printed dates: start at the latest
    // boundary this month that has already passed, end at the next month start
    // or the next window still ahead, whichever is first.
    let openStart = monthStart;
    let currentEnd = startOfNextUtcMonth(now);
    for (const window of windows) {
      if (window.end <= now && window.end > openStart) {
        openStart = window.end;
      }
    }
    // Clip against the EARLIEST window that starts later. Without this the open
    // window swallows that cycle and its charges are counted on two invoices.
    // The `< currentEnd` guard makes this a running MINIMUM, so the result does
    // not depend on `windows` being start-descending here.
    for (const window of windows) {
      if (window.start > openStart && window.start < currentEnd) {
        currentEnd = window.start;
      }
    }

    if (currentEnd > openStart) {
      windows.push({
        id: formatInvoiceWindowId(openStart),
        start: openStart,
        end: currentEnd,
        isCurrent: true,
      });
    } else if (windows.length > 0) {
      // Degenerate: the open period collapsed to nothing. Exactly one window
      // must always carry `isCurrent`, so fall back to the newest.
      const newest = windows.reduce((best, window) =>
        window.start > best.start ? window : best,
      );
      newest.isCurrent = true;
    }
  }

  // 3. Calendar-month fallback, emitted as uncovered sub-ranges only.
  const covered: Span[] = windows.map((window) => ({
    start: window.start,
    end: window.end,
  }));
  // Ids are the shareable URL segment and the detail lookup key, so they must be
  // unique. Ids are DAY-granular while a window `start` carries a time of day,
  // so a gap can legitimately share a day with an existing window — the common
  // case being a cycle anchored on the 1st at a non-midnight time, whose month
  // gap runs from midnight up to that anchor.
  //
  // Such a gap is MERGED into the window it collides with, never dropped:
  // dropping it silently un-covers real time and puts every charge in it on ZERO
  // invoices, which is the exact bug the sub-range emission above exists to
  // prevent. A gap and a same-day window are disjoint by construction (the gap
  // came from subtracting that window), and `subtractCovered` emits maximal
  // gaps, so the two are always adjacent and their union is contiguous.
  const windowsById = new Map(windows.map((window) => [window.id, window]));
  const months = [...input.contentMonths].sort(
    (a, b) => a.getTime() - b.getTime(),
  );
  for (const month of months) {
    const monthStart = startOfUtcMonth(month);
    // Clamped to `now`: a fallback gap must never run past the present. The open
    // cycle legitimately extends into the future (rules 1–2 own that), but a
    // rule-3 gap covering the REMAINDER of the current month is not a billing
    // period — it would render as a "No charges · $0.00" invoice dated in the
    // future, sitting ABOVE the real Current row and consuming one of the three
    // default page slots. Because `loadContentMonths` unions the credit ledger
    // and the retired daily drip wrote a row every day, that fired for every account
    // whose anchor day is not the 1st. Nothing can bucket after `now`, so
    // clamping cannot strand a charge.
    const monthEnd = startOfNextUtcMonth(monthStart);
    const clampedEnd = monthEnd > now ? now : monthEnd;
    if (clampedEnd <= monthStart) {
      continue;
    }
    for (const gap of subtractCovered(monthStart, clampedEnd, covered)) {
      const id = formatInvoiceWindowId(gap.start);
      const collision = windowsById.get(id);
      if (collision) {
        // Absorb the gap so the day stays fully covered. Extending `start`
        // backward cannot change the id: both fall on the same UTC day.
        if (gap.start < collision.start) {
          collision.start = gap.start;
        }
        if (gap.end > collision.end) {
          collision.end = gap.end;
        }
      } else {
        const window: InvoiceWindow = {
          id,
          start: gap.start,
          end: gap.end,
          isCurrent: false,
        };
        windows.push(window);
        windowsById.set(id, window);
      }
      covered.push(gap);
    }
  }

  windows.sort((a, b) => b.start.getTime() - a.start.getTime());
  return windows;
}

/** A charge, reduced to just what window bucketing needs. */
export interface BucketableCharge {
  periodStart: Date | null;
  createdAt: Date;
}

/**
 * The instant a charge buckets on: `periodStart ?? createdAt`, NOT `createdAt`.
 *
 * `nextPaydayRetryAt` pushes dunning retries to the next 1st or 15th, so a
 * charge that finally succeeds on Mar 15 can be paying for the Mar 7 – Apr 7
 * cycle; it belongs to the period it pays for. Top-ups and one-times never carry
 * period bounds (only renewal PIs set them), so they bucket by when they were
 * charged.
 */
export function bucketInstantFor(charge: BucketableCharge): Date {
  return charge.periodStart ?? charge.createdAt;
}

/** Whether a charge falls inside the half-open window `[start, end)`. */
export function chargeFallsInWindow(
  charge: BucketableCharge,
  window: { start: Date; end: Date },
): boolean {
  const at = bucketInstantFor(charge);
  return at >= window.start && at < window.end;
}

/** The per-charge money facts the invoice status mapping needs. */
export interface InvoiceStatusCharge {
  kind: string;
  status: string;
  /** Σ of that charge's SUCCEEDED reversals — see `refund-service.ts`. */
  amountRefundedUsd: number;
  amountUsd: number;
}

/**
 * Invoice money status from the charges inside a window.
 *
 * A refund is reconciled in place on the ORIGINAL row (there is no negative
 * charge row), so the window's status is derived from BOTH the terminal status
 * and the refunded amount:
 *   - every charge fully refunded            → REFUNDED
 *   - some money refunded, some still paid   → PARTIALLY_REFUNDED
 *   - nothing refunded                       → PAID
 *
 * Taking the AMOUNTS rather than only the statuses is what makes a single
 * partially-refunded charge report PARTIALLY_REFUNDED: such a charge keeps
 * `status: 'SUCCEEDED'` with a non-zero `amountRefundedUsd`, so a
 * status-only mapping would call the whole window `PAID`.
 */
export function invoiceStatusFor(
  charges: readonly InvoiceStatusCharge[],
): InvoiceStatus {
  // A window with no charges is NOT "Paid $0.00". Credit-only periods are real
  // (`loadContentMonths` unions the credit ledger, so a month whose only content
  // was usage or grant entries still produces a window). No renewal is ever
  // owed and no trial exists, so `DUE` and `FREE_TRIAL` are no longer derived.
  if (charges.length === 0) {
    return 'NO_CHARGES';
  }
  // Accumulate in integer CENTS, not floating-point USD. Summing `number` USD
  // across charges and then branching on `paidUsd > 0` lets representation error
  // decide an invoice's displayed status: a residue of ~1e-14 from a chain of
  // float subtractions reads as `> 0` and reports a fully refunded invoice as
  // PARTIALLY_REFUNDED. Cents are exact for every value this can hold, so the
  // comparisons below are exact too — no epsilon needed.
  let refundedCents = 0;
  let paidCents = 0;
  for (const charge of charges) {
    // A FAILED charge is neither refunded nor paid; it contributes nothing.
    if (charge.status === 'FAILED' || charge.status === 'PENDING') {
      continue;
    }
    const amountCents = Math.round(charge.amountUsd * 100);
    const refunded = Math.min(
      Math.round(charge.amountRefundedUsd * 100),
      amountCents,
    );
    refundedCents += refunded;
    paidCents += amountCents - refunded;
  }
  if (refundedCents <= 0) {
    return 'PAID';
  }
  return paidCents > 0 ? 'PARTIALLY_REFUNDED' : 'REFUNDED';
}
