'use client';

import type { JSX } from 'react';
import type {
  InvoiceDetail,
  InvoiceLineItem,
} from '@canopy/protocol/settings/billing';
import { InvoiceDetailView } from '@canopy/ui-shared/components/InvoiceDetailView';
import { SKELETON_KEEP, Skeleton } from '@canopy/ui-shared/components';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';

function sampleLineItem(id: string, chargedAt: string): InvoiceLineItem {
  return {
    id,
    kind: 'CREDITS',
    status: 'SUCCEEDED',
    description: 'AI Credits',
    quantity: null,
    unitPriceUsd: null,
    amountUsd: 10,
    amountRefundedUsd: 0,
    servicePeriodStart: null,
    servicePeriodEnd: null,
    chargedAt,
    cardBrand: null,
    cardLast4: null,
  };
}

/** A closed period with two charges and no credit activity. */
const SAMPLE_INVOICE: InvoiceDetail = {
  id: '2026-01-01',
  number: 'INV-20260101',
  issuedAt: '2026-02-01T00:00:00.000Z',
  periodStart: '2026-01-01T00:00:00.000Z',
  periodEnd: '2026-02-01T00:00:00.000Z',
  currency: 'usd',
  status: 'PAID',
  isCurrent: false,
  billTo: { kind: 'user', name: 'Sample name', email: 'name@example.com' },
  lineItems: [
    sampleLineItem('sample-1', '2026-01-05T00:00:00.000Z'),
    sampleLineItem('sample-2', '2026-01-20T00:00:00.000Z'),
  ],
  subtotalUsd: 20,
  taxUsd: 0,
  totalUsd: 20,
  amountPaidUsd: 20,
  amountRefundedUsd: 0,
  credits: {
    usageGroups: [],
    totalUsedCredits: 0,
    addedGroups: [],
    totalAddedCredits: 0,
  },
};

const sampleDate = (iso: string): string => iso.slice(0, 10);

/**
 * An invoice page (`account.invoice`, `organization.invoice`) before it
 * loads: `InvoiceDetailPage`'s column and measure, its back link as itself,
 * and the invoice document drawn from a sample.
 */
export function invoiceDetailLoadingBody(): JSX.Element {
  return (
    <SettingsPageColumn>
      <div className="w-full max-w-3xl">
        <Skeleton loading label="Loading invoice">
          <InvoiceDetailView
            invoice={SAMPLE_INVOICE}
            formatDate={sampleDate}
            backLink={
              <span {...SKELETON_KEEP} className="text-s fg-secondary">
                ← Back to billing
              </span>
            }
          />
        </Skeleton>
      </div>
    </SettingsPageColumn>
  );
}
