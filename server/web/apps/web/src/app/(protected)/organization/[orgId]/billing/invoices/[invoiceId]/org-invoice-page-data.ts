import { headers } from 'next/headers';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { InvoiceDetail } from '@/lib/billing/invoice-service';
import { readOrganizationInvoicePageData } from '@/lib/settings/organization-page-data';

export type OrgInvoicePageResult =
  | { kind: 'not-found' }
  | { kind: 'ok'; invoice: InvoiceDetail };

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
