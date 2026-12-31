'use client';

import type { JSX } from 'react';
import { accountBillingPath } from '@canopy/protocol/billing';
import type { SettingsPageProps } from '../pages/page-props';
import { InvoiceDetailPage } from './invoice-detail-page';

export function AccountInvoicePage({
  page,
}: SettingsPageProps<'account.invoice'>): JSX.Element {
  return (
    <InvoiceDetailPage
      invoice={page.data.invoice}
      backHref={accountBillingPath()}
      backLabel="Back to billing"
      headingLevel="h2"
    />
  );
}
