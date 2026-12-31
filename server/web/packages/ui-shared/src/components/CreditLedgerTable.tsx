import type { JSX } from 'react';
import type { AiCreditsLedgerEntry } from '@canopy/protocol';
import { formatCredits } from '../lib/billing-format';
import { DataTable } from '../primitives/DataTable';

export type CreditLedgerRow = Pick<
  AiCreditsLedgerEntry,
  'id' | 'createdAt' | 'credits' | 'description'
>;

export interface CreditLedgerTableProps {
  entries: CreditLedgerRow[];
  formatDate: (iso: string) => string;
}

function creditLabel(credits: number): string {
  return credits > 0 ? `+${formatCredits(credits)}` : formatCredits(credits);
}

export function CreditLedgerTable({
  entries,
  formatDate,
}: CreditLedgerTableProps): JSX.Element {
  return (
    <div>
      <DataTable
        className="hidden sm:block"
        caption="AI Credits activity"
        rows={entries}
        rowKey={(entry) => entry.id}
        rowAttributes={(entry) => ({
          'data-testid': `credit-ledger-row-${entry.id}`,
        })}
        columns={[
          {
            key: 'date',
            header: 'Date',
            tone: 'secondary',
            render: (entry) => formatDate(entry.createdAt),
          },
          {
            key: 'description',
            header: 'Description',
            tone: 'primary',
            overflow: 'wrap',
            render: (entry) => entry.description ?? '—',
          },
          {
            key: 'credits',
            header: 'AI Credits',
            align: 'right',
            render: (entry) => (
              <span
                className={entry.credits < 0 ? 'fg-secondary' : 'fg-primary'}
              >
                {creditLabel(entry.credits)}
              </span>
            ),
          },
        ]}
      />

      <ul className="flex flex-col divide-y sm:hidden">
        {entries.map((entry) => (
          <li
            key={entry.id}
            data-testid={`credit-ledger-card-${entry.id}`}
            className="flex flex-col gap-1 py-3"
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 break-words text-s fg-primary">
                {entry.description ?? '—'}
              </span>
              <span
                className={`whitespace-nowrap text-s font-medium ${
                  entry.credits < 0 ? 'fg-secondary' : 'fg-primary'
                }`}
              >
                {creditLabel(entry.credits)}
              </span>
            </div>
            <div className="text-xs fg-secondary">
              {formatDate(entry.createdAt)}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
