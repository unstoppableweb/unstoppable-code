import { formatMonthDay } from './billing-format';
import type { BillingStatusTone } from './billing-status-tone';

export type InvoiceStatus =
  | 'PAID'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED'
  | 'NO_CHARGES'
  | 'DUE'
  | 'FREE_TRIAL';

export const INVOICE_STATUS_LABELS: Readonly<Record<InvoiceStatus, string>> = {
  PAID: 'Paid',
  REFUNDED: 'Refunded',
  PARTIALLY_REFUNDED: 'Partially refunded',
  NO_CHARGES: 'No charges',
  DUE: 'Payment due',
  FREE_TRIAL: 'Free trial',
};

export const CURRENT_INVOICE_LABEL = 'Current';

const STATUS_LABELS_BY_KEY: ReadonlyMap<string, string> = new Map(
  Object.entries(INVOICE_STATUS_LABELS),
);

export const INVOICE_STATUS_TONES: Readonly<
  Record<InvoiceStatus, BillingStatusTone>
> = {
  PAID: 'neutral',
  REFUNDED: 'info',
  PARTIALLY_REFUNDED: 'info',
  NO_CHARGES: 'neutral',
  DUE: 'warning',
  FREE_TRIAL: 'neutral',
};

const STATUS_TONES_BY_KEY: ReadonlyMap<string, BillingStatusTone> = new Map(
  Object.entries(INVOICE_STATUS_TONES),
);

export function invoiceStatusTone(status: string): BillingStatusTone {
  return STATUS_TONES_BY_KEY.get(status) ?? 'neutral';
}

export function isUnpaidCurrentInvoice(invoice: {
  isCurrent: boolean;
  status: string;
}): boolean {
  return invoice.isCurrent && invoice.status === 'DUE';
}

export function humanizeInvoiceStatus(status: string): string {
  const known = STATUS_LABELS_BY_KEY.get(status);
  if (known !== undefined) {
    return known;
  }
  const spaced = status.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (spaced === '') {
    return 'Unknown';
  }
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

interface UtcDateParts {
  year: string;
  month: string;
  day: string;
}

function utcDateParts(iso: string): UtcDateParts | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return null;
  }
  const date = new Date(ms);
  return {
    year: String(date.getUTCFullYear()).padStart(4, '0'),
    month: String(date.getUTCMonth() + 1).padStart(2, '0'),
    day: String(date.getUTCDate()).padStart(2, '0'),
  };
}

export function formatInvoiceNumber(iso: string): string {
  const parts = utcDateParts(iso);
  return parts ? `INV-${parts.year}${parts.month}${parts.day}` : `INV-${iso}`;
}

export function formatUtcDate(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return iso;
  }
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatUtcDateRange(startIso: string, endIso: string): string {
  return `${formatMonthDay(startIso, { timeZone: 'UTC' })} – ${formatMonthDay(
    endIso,
    { timeZone: 'UTC' },
  )}`;
}
