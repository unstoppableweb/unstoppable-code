import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationInvoicePage } from '@canopy/ui-app/settings/billing/OrganizationInvoicePage';
import { loadOrgInvoicePageData } from './org-invoice-page-data';

interface OrgInvoicePageProps {
  params: Promise<{ orgId: string; invoiceId: string }>;
}

/**
 * `/organization/[orgId]/billing/invoices/[invoiceId]` — the shareable org
 * invoice document for one billing period. It keeps this URL after billing
 * moved into the settings subtabs — it is a standalone full page, not part of
 * the tab shell, so only its back link moved. OWNER/ADMIN only; every other
 * case 404s, matching the "hide, don't leak" convention on the billing subtab
 * itself.
 */
export default async function OrgInvoicePage({
  params,
}: OrgInvoicePageProps): Promise<JSX.Element> {
  const { orgId, invoiceId } = await params;
  const result = await loadOrgInvoicePageData(orgId, invoiceId);

  if (result.kind === 'not-found') {
    notFound();
  }

  return (
    <OrganizationInvoicePage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'settings',
        subtab: 'billing',
        invoiceId,
      }}
      page={{ kind: 'organization.invoice', data: { invoice: result.invoice } }}
    />
  );
}
