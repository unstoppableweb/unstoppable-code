import type { JSX } from 'react';
import { formatUsd } from '../lib/money-format';
import { formatCardLabel } from '../lib/card-display';
import {
  billingChargeStatusTone,
  humanizeBillingChargeKind,
  humanizeBillingChargeStatus,
  resolveBillingChargeDisplayStatus,
} from '../lib/billing-charge-display';
import { BillingStatusPill } from './BillingStatusPill';
import { DataTable } from '../primitives/DataTable';

export interface BillingHistoryCharge {
  id: string;
  kind: string;
  status: string;
  amountUsd: number;
  amountRefundedUsd?: number | null;
  description: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: string;
}

export interface BillingHistoryTableProps {
  charges: BillingHistoryCharge[];
  formatDate: (iso: string) => string;
}

function cardLabelFor(charge: BillingHistoryCharge): string {
  if (charge.cardBrand && charge.cardLast4) {
    return formatCardLabel(charge.cardBrand, charge.cardLast4);
  }
  if (charge.cardLast4) {
    return `····${charge.cardLast4}`;
  }
  return '';
}

function descriptionFor(charge: BillingHistoryCharge): string {
  return charge.description ?? humanizeBillingChargeKind(charge.kind);
}

function displayStatusFor(charge: BillingHistoryCharge): string {
  return resolveBillingChargeDisplayStatus(
    charge.status,
    charge.amountUsd,
    charge.amountRefundedUsd,
  );
}

function refundedNoteFor(
  charge: BillingHistoryCharge,
  displayStatus: string,
): string | null {
  if (displayStatus !== 'REFUNDED' && displayStatus !== 'PARTIALLY_REFUNDED') {
    return null;
  }
  const refunded = charge.amountRefundedUsd ?? 0;
  if (!Number.isFinite(refunded) || refunded <= 0) {
    return null;
  }
  const clamped = Number.isFinite(charge.amountUsd)
    ? Math.min(refunded, charge.amountUsd)
    : refunded;
  return `${formatUsd(clamped)} refunded`;
}

export function BillingHistoryTable({
  charges,
  formatDate,
}: BillingHistoryTableProps): JSX.Element {
  return (
    <div>
      <DataTable
        className="hidden sm:block"
        caption="Billing history"
        rows={charges}
        rowKey={(charge) => charge.id}
        rowAttributes={(charge) => ({
          'data-testid': `billing-history-row-${charge.id}`,
        })}
        columns={[
          {
            key: 'date',
            header: 'Date',
            tone: 'secondary',
            render: (charge) => formatDate(charge.createdAt),
          },
          {
            key: 'description',
            header: 'Description',
            tone: 'primary',
            overflow: 'wrap',
            render: (charge) => descriptionFor(charge),
          },
          {
            key: 'card',
            header: 'Card',
            tone: 'tertiary',
            render: (charge) => cardLabelFor(charge),
          },
          {
            key: 'status',
            header: 'Status',
            render: (charge) => {
              const displayStatus = displayStatusFor(charge);
              return (
                <BillingStatusPill
                  label={humanizeBillingChargeStatus(displayStatus)}
                  tone={billingChargeStatusTone(displayStatus)}
                />
              );
            },
          },
          {
            key: 'amount',
            header: 'Amount',
            align: 'right',
            tone: 'primary',
            render: (charge) => {
              const refundedNote = refundedNoteFor(
                charge,
                displayStatusFor(charge),
              );
              return (
                <>
                  {formatUsd(charge.amountUsd)}
                  {refundedNote ? (
                    <span
                      className="block text-xs fg-tertiary"
                      data-testid={`billing-history-refunded-${charge.id}`}
                    >
                      {refundedNote}
                    </span>
                  ) : null}
                </>
              );
            },
          },
        ]}
      />

      <ul className="flex flex-col divide-y sm:hidden">
        {charges.map((charge) => {
          const card = cardLabelFor(charge);
          const displayStatus = displayStatusFor(charge);
          const refundedNote = refundedNoteFor(charge, displayStatus);
          return (
            <li
              key={charge.id}
              data-testid={`billing-history-card-${charge.id}`}
              className="flex flex-col gap-1 px-2 py-3"
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 break-words text-s font-medium fg-primary">
                  {descriptionFor(charge)}
                </span>
                <span className="flex flex-col items-end">
                  <span className="whitespace-nowrap text-s font-medium tabular-nums fg-primary">
                    {formatUsd(charge.amountUsd)}
                  </span>
                  {refundedNote ? (
                    <span
                      className="whitespace-nowrap text-xs tabular-nums fg-tertiary"
                      data-testid={`billing-history-card-refunded-${charge.id}`}
                    >
                      {refundedNote}
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <BillingStatusPill
                  label={humanizeBillingChargeStatus(displayStatus)}
                  tone={billingChargeStatusTone(displayStatus)}
                />
                <span className="text-xs fg-tertiary">
                  {formatDate(charge.createdAt)}
                  {card ? ` · ${card}` : ''}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
