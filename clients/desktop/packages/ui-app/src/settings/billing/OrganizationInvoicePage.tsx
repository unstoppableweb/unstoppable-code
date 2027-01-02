'use client';

import type { JSX } from 'react';
import {
  accountBillingPath,
  organizationBillingPath,
} from '@canopy/protocol/billing';
import type { SettingsPageProps } from '../pages/page-props';
import { InvoiceDetailPage } from './invoice-detail-page';

export function OrganizationInvoicePage({
  route,
  page,
}: SettingsPageProps<'organization.invoice'>): JSX.Element {
  return (
    <InvoiceDetailPage
      invoice={page.data.invoice}
      backHref={
        route.scope === 'organization'
          ? organizationBillingPath(route.organizationId)
          : accountBillingPath()
      }
      backLabel="Back to billing"
    />
  );
}
