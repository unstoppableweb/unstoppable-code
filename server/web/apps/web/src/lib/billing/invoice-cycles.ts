import type { InvoiceStatus } from '@canopy/ui-shared/lib/invoice-display';

import { addMonthsClamped, anchorDayOf } from './billing-period';

const INVOICE_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface RenewalCycleBound {
  periodStart: Date;
  periodEnd: Date | null;
}

export interface InvoiceWindow {
  id: string;
  start: Date;
  end: Date;
  isCurrent: boolean;
}

export function formatInvoiceWindowId(start: Date): string {
  const year = String(start.getUTCFullYear()).padStart(4, '0');
  const month = String(start.getUTCMonth() + 1).padStart(2, '0');
  const day = String(start.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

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

export function isSameUtcDay(a: Date, b: Date): boolean {
  return formatInvoiceWindowId(a) === formatInvoiceWindowId(b);
}

export function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function startOfNextUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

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

interface Span {
  start: Date;
  end: Date;
}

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

export function buildInvoiceWindows(input: {
  renewalBounds: readonly RenewalCycleBound[];
  contentMonths: readonly Date[];
  now: Date;
}): InvoiceWindow[] {
  const collapsed = collapseByUtcDay(input.renewalBounds);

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

  const { now } = input;
  const monthStart = startOfUtcMonth(now);

  const sameDay = windows.find(
    (window) => isSameUtcDay(window.start, monthStart) && window.end > now,
  );
  const openWindow =
    sameDay ??
    windows.find((window) => window.start <= now && window.end > now);
  if (openWindow) {
    openWindow.isCurrent = true;
  } else {
    let openStart = monthStart;
    let currentEnd = startOfNextUtcMonth(now);
    for (const window of windows) {
      if (window.end <= now && window.end > openStart) {
        openStart = window.end;
      }
    }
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
      const newest = windows.reduce((best, window) =>
        window.start > best.start ? window : best,
      );
      newest.isCurrent = true;
    }
  }

  const covered: Span[] = windows.map((window) => ({
    start: window.start,
    end: window.end,
  }));
  const windowsById = new Map(windows.map((window) => [window.id, window]));
  const months = [...input.contentMonths].sort(
    (a, b) => a.getTime() - b.getTime(),
  );
  for (const month of months) {
    const monthStart = startOfUtcMonth(month);
    const monthEnd = startOfNextUtcMonth(monthStart);
    const clampedEnd = monthEnd > now ? now : monthEnd;
    if (clampedEnd <= monthStart) {
      continue;
    }
    for (const gap of subtractCovered(monthStart, clampedEnd, covered)) {
      const id = formatInvoiceWindowId(gap.start);
      const collision = windowsById.get(id);
      if (collision) {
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

export interface BucketableCharge {
  periodStart: Date | null;
  createdAt: Date;
}

export function bucketInstantFor(charge: BucketableCharge): Date {
  return charge.periodStart ?? charge.createdAt;
}

export function chargeFallsInWindow(
  charge: BucketableCharge,
  window: { start: Date; end: Date },
): boolean {
  const at = bucketInstantFor(charge);
  return at >= window.start && at < window.end;
}

export interface InvoiceStatusCharge {
  kind: string;
  status: string;
  amountRefundedUsd: number;
  amountUsd: number;
}

export function invoiceStatusFor(
  charges: readonly InvoiceStatusCharge[],
): InvoiceStatus {
  if (charges.length === 0) {
    return 'NO_CHARGES';
  }
  let refundedCents = 0;
  let paidCents = 0;
  for (const charge of charges) {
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
