import type { JSX } from 'react';
import { notFound, redirect } from 'next/navigation';
import { AccountInvoicePage as SharedAccountInvoicePage } from '@canopy/ui-app/settings/billing/AccountInvoicePage';
import { loadAccountInvoicePageData } from './account-invoice-page-data';

interface AccountInvoicePageProps {
  params: Promise<{ invoiceId: string }>;
}

/**
 * `/account/billing/invoices/[invoiceId]` — the shareable personal invoice
 * document for one billing period. Thin server component: resolves via
 * {@link loadAccountInvoicePageData}, then renders the shared invoice page
 * (the same `InvoiceDetailPage` the org route renders) with the loaded DTO.
 *
 * The layout's `AccountPageHeader` prefix-matches `/account/billing`, so the
 * page is still titled Billing here and the rail keeps Billing current.
 */
export default async function AccountInvoicePage({
  params,
}: AccountInvoicePageProps): Promise<JSX.Element> {
  const { invoiceId } = await params;
  const result = await loadAccountInvoicePageData(invoiceId);

  if (result.kind === 'unauthenticated') {
    redirect('/login');
  }
  if (result.kind === 'billing-disabled') {
    redirect('/account/billing');
  }
  if (result.kind === 'not-found') {
    notFound();
  }

  // `account/layout.tsx` already renders the page `h1`; the shared page uses
  // an `h2` and returns to `/account/billing`.
  return (
    <SharedAccountInvoicePage
      route={{ scope: 'account', page: 'billing', invoiceId }}
      page={{ kind: 'account.invoice', data: { invoice: result.invoice } }}
    />
  );
}
