import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import type { InvoiceDetail } from '@/lib/billing/invoice-service';
import { readAccountInvoice } from '@/lib/settings/account-page-data';

export type AccountInvoicePageResult =
  | { kind: 'unauthenticated' }
  | { kind: 'billing-disabled' }
  | { kind: 'not-found' }
  | { kind: 'ok'; invoice: InvoiceDetail };

export async function loadAccountInvoicePageData(
  invoiceId: string,
): Promise<AccountInvoicePageResult> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return { kind: 'unauthenticated' };
  }

  const billingEnabled = await isCanopyBillingEnabledForBrowserUser(
    session.user,
  );
  if (!billingEnabled) {
    return { kind: 'billing-disabled' };
  }

  const accountUser = await getFreshSessionUser(await headers());
  if (!accountUser) {
    return { kind: 'unauthenticated' };
  }

  const result = await readAccountInvoice(accountUser, invoiceId);
  return result.status === 'ok'
    ? { kind: 'ok', invoice: result.data.invoice }
    : { kind: 'not-found' };
}
