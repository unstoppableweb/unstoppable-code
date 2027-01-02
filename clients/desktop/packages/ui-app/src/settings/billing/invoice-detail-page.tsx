'use client';

import type { JSX } from 'react';
import { InvoiceDetailView } from '@canopy/ui-shared/components/InvoiceDetailView';
import type { InvoiceDetail } from '@canopy/protocol/settings/billing';
import { SettingsLink, useSettingsPrivacy } from '../host';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';

function formatChargedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return iso;
  }
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export interface InvoiceDetailPageProps {
  invoice: InvoiceDetail;
  backHref: string;
  backLabel: string;
  headingLevel?: 'h1' | 'h2';
}

export function InvoiceDetailPage({
  invoice,
  backHref,
  backLabel,
  headingLevel,
}: InvoiceDetailPageProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <SettingsPageColumn>
      <div className="w-full max-w-3xl">
        <InvoiceDetailView
          invoice={invoice}
          formatDate={formatChargedAt}
          headingLevel={headingLevel}
          blockBillToFromReplay={blockClassName !== ''}
          backLink={
            <SettingsLink
              href={backHref}
              data-testid="invoice-detail-back"
              className="focus-ring rounded text-s fg-secondary transition-colors hover:fg-primary"
            >
              {`← ${backLabel}`}
            </SettingsLink>
          }
        />
      </div>
    </SettingsPageColumn>
  );
}
