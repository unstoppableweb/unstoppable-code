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

export function InvoiceRowView({
  invoice,
  onOpen,
  testId,
}: {
  readonly invoice: InvoiceListItem;
  readonly onOpen: () => void;
  readonly testId?: string;
}): JSX.Element {
  const due = invoice.isCurrent && invoice.status === 'DUE';
  return (
    <SettingsButtonRow
      trailing="open"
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
