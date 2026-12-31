import type { JSX } from 'react';
import { notFound, redirect } from 'next/navigation';
import { AccountInvoicePage as SharedAccountInvoicePage } from '@canopy/ui-app/settings/billing/AccountInvoicePage';
import { loadAccountInvoicePageData } from './account-invoice-page-data';

interface AccountInvoicePageProps {
  params: Promise<{ invoiceId: string }>;
}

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

  return (
    <SharedAccountInvoicePage
      route={{ scope: 'account', page: 'billing', invoiceId }}
      page={{ kind: 'account.invoice', data: { invoice: result.invoice } }}
    />
  );
}
