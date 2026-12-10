'use client';

import type { JSX } from 'react';
import type { InvoiceListItem } from '@canopy/protocol/settings/billing';
import {
  BillingStatusPill,
  SettingsButtonRow,
  SettingsRowsValue,
} from '@canopy/ui-shared/components';
import {
  CURRENT_INVOICE_LABEL,
  formatUsdExact,
  formatUtcDateRange,
  humanizeInvoiceStatus,
  invoiceStatusTone,
} from '@canopy/ui-shared/lib';

/** An invoice: a document, so the whole row opens it. */
export function InvoiceRowView({
  invoice,
  onOpen,
  testId,
}: {
  readonly invoice: InvoiceListItem;
  readonly onOpen: () => void;
  readonly testId?: string;
}): JSX.Element {
  // One badge a row (Daniil, 2026-11-26): the open period reads Current,
  // unless it is unpaid, which matters more and reads Payment due; a closed
  // period reads its status.
  const due = invoice.isCurrent && invoice.status === 'DUE';
  return (
    <SettingsButtonRow
      trailing="open"
      // The section is titled Invoices, so a row is its number alone, on one
      // line. The badge, total and chevron sit centered on the row's two
      // lines, and the number needs no tooltip: it is short and opens whole
      // in the invoice (Daniil, 2026-11-30).
      label={<span className="block truncate-fade">{invoice.number}</span>}
      description={formatUtcDateRange(invoice.periodStart, invoice.periodEnd)}
      meta={
        <span className="flex items-center gap-3">
          {invoice.isCurrent && !due ? (
            <BillingStatusPill label={CURRENT_INVOICE_LABEL} tone="accent" />
          ) : (
            <BillingStatusPill
              label={humanizeInvoiceStatus(invoice.status)}
              tone={invoiceStatusTone(invoice.status)}
            />
          )}
          {/* The whole amount: totals are compared, never shortened. */}
          <SettingsRowsValue numeric emphasis="title">
            {formatUsdExact(invoice.totalUsd)}
          </SettingsRowsValue>
        </span>
      }
      onClick={onOpen}
      data-testid={testId}
    />
  );
}
