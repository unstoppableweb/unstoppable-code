import type { JSX, ReactNode } from 'react';
import { formatUsd } from '../lib/money-format';
import { formatCardLabel } from '../lib/card-display';
import {
  CURRENT_INVOICE_LABEL,
  formatUtcDate,
  formatUtcDateRange,
  humanizeInvoiceStatus,
  invoiceStatusTone,
  isUnpaidCurrentInvoice,
} from '../lib/invoice-display';
import { BillingStatusPill } from './BillingStatusPill';

export interface InvoicesTableInvoice {
  id: string;
  number: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  isCurrent: boolean;
  totalUsd: number;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoicesTableLinkProps {
  href: string;
  className: string;
  children: ReactNode;
  'data-testid': string;
}

export interface InvoicesTableProps {
  invoices: InvoicesTableInvoice[];
  hrefFor: (invoice: InvoicesTableInvoice) => string;
  renderLink: (props: InvoicesTableLinkProps) => ReactNode;
}

function cardLabelFor(invoice: InvoicesTableInvoice): string {
  if (invoice.cardBrand && invoice.cardLast4) {
    return formatCardLabel(invoice.cardBrand, invoice.cardLast4);
  }
  if (invoice.cardLast4) {
    return `····${invoice.cardLast4}`;
  }
  return '';
}

const ROW_GRID_COLUMNS =
  'sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_8.5rem_9rem]';

function StatusCell({
  invoice,
}: {
  invoice: InvoicesTableInvoice;
}): JSX.Element {
  if (isUnpaidCurrentInvoice(invoice)) {
    return (
      <span className="flex flex-wrap gap-1">
        <BillingStatusPill label={CURRENT_INVOICE_LABEL} tone="accent" />
        <BillingStatusPill
          label={humanizeInvoiceStatus(invoice.status)}
          tone={invoiceStatusTone(invoice.status)}
          data-testid={`invoice-status-due-${invoice.id}`}
        />
      </span>
    );
  }
  if (invoice.isCurrent) {
    return <BillingStatusPill label={CURRENT_INVOICE_LABEL} tone="accent" />;
  }
  return (
    <BillingStatusPill
      label={humanizeInvoiceStatus(invoice.status)}
      tone={invoiceStatusTone(invoice.status)}
    />
  );
}

export function InvoicesTable({
  invoices,
  hrefFor,
  renderLink,
}: InvoicesTableProps): JSX.Element {
  return (
    <ul className="flex flex-col divide-y" data-testid="invoices-list">
      {invoices.map((invoice) => {
        const card = cardLabelFor(invoice);
        return (
          <li key={invoice.id}>
            {renderLink({
              href: hrefFor(invoice),
              className: `focus-ring grid grid-cols-1 gap-1 rounded-md px-2 py-3 transition-colors hover:bg-subtle sm:items-center sm:gap-4 ${ROW_GRID_COLUMNS}`,
              'data-testid': `invoice-row-${invoice.id}`,
              children: (
                <>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-s font-medium fg-primary">
                      {invoice.number}
                    </span>
                    <span className="text-xs fg-tertiary">
                      {formatUtcDate(invoice.issuedAt)}
                    </span>
                  </span>

                  <span className="min-w-0 text-xs fg-secondary sm:text-s">
                    {formatUtcDateRange(invoice.periodStart, invoice.periodEnd)}
                  </span>

                  <span className="flex sm:justify-start">
                    <StatusCell invoice={invoice} />
                  </span>

                  <span className="flex items-baseline gap-2 sm:flex-col sm:items-end sm:gap-0.5">
                    <span className="whitespace-nowrap text-s font-medium tabular-nums fg-primary">
                      {formatUsd(invoice.totalUsd)}
                    </span>
                    {card ? (
                      <span className="whitespace-nowrap text-xs fg-tertiary">
                        {card}
                      </span>
                    ) : null}
                  </span>
                </>
              ),
            })}
          </li>
        );
      })}
    </ul>
  );
}
