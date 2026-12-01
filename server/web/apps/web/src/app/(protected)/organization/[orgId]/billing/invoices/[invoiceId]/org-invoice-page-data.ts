// ---------------------------------------------------------------------------
// Loader for the org invoice detail page, colocated with the route per the
// `member-profile-page-data.ts` precedent.
//
// EVERYTHING that is not an authorized view resolves to `not-found` — flag off,
// non-member, MEMBER role, and unknown id alike — so an org invoice URL leaks
// nothing about whether the org or the invoice exists. Invoices are financial
// documents, so access is OWNER/ADMIN (mirroring charge history) rather than
// the any-member summary rule.
//
// The authorized read lives in `readOrganizationInvoicePageData`, which the
// hosted settings endpoint shares; this loader keeps the request session.
// There is deliberately no detail API route of its own.
// ---------------------------------------------------------------------------

import { headers } from 'next/headers';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { InvoiceDetail } from '@/lib/billing/invoice-service';
import { readOrganizationInvoicePageData } from '@/lib/settings/organization-page-data';

export type OrgInvoicePageResult =
  /** Not authorized, flag off, or unknown id — the caller calls `notFound()`. */
  { kind: 'not-found' } | { kind: 'ok'; invoice: InvoiceDetail };

export async function loadOrgInvoicePageData(
  orgId: string,
  invoiceId: string,
): Promise<OrgInvoicePageResult> {
  const request = new Request('https://canopy.internal/org-invoice', {
    headers: await headers(),
  });
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    return { kind: 'not-found' };
  }

  const result = await readOrganizationInvoicePageData(
    { user: authResult.user },
    orgId,
    invoiceId,
  );
  return result.status === 'ok'
    ? { kind: 'ok', invoice: result.data.invoice }
    : { kind: 'not-found' };
}
