// ---------------------------------------------------------------------------
// Loader for the personal invoice detail page, colocated with the route per the
// `member-profile-page-data.ts` precedent.
//
// There is deliberately NO detail API route — the page is a server component
// that reads through `readAccountInvoice`, which the hosted settings endpoint
// shares.
// ---------------------------------------------------------------------------

import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import type { InvoiceDetail } from '@/lib/billing/invoice-service';
import { readAccountInvoice } from '@/lib/settings/account-page-data';

export type AccountInvoicePageResult =
  /** No session — the caller redirects to `/login`. */
  | { kind: 'unauthenticated' }
  /** Billing flag off — the caller redirects back to `/account/billing`. */
  | { kind: 'billing-disabled' }
  /** Unknown or malformed invoice id — the caller calls `notFound()`. */
  | { kind: 'not-found' }
  | { kind: 'ok'; invoice: InvoiceDetail };

/**
 * Resolve the personal invoice detail for `invoiceId`, or the reason it cannot
 * be shown. A malformed or unmatched id resolves to `not-found` (the service
 * validates the `YYYY-MM-DD` shape and returns `null`), so a hand-edited URL
 * 404s rather than throwing.
 */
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
