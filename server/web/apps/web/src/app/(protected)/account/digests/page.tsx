import type { JSX } from 'react';
import { AccountDigestsPage as AccountDigestsPageView } from '@canopy/ui-app/settings/digests/AccountDigestsPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readAccountDigestArchive } from '@/lib/settings/digest-page-data';

/**
 * `/account/digests` — the viewer's digest archive. Renders inside the account
 * layout's rail and page header; the Notifications page links here and the digest
 * email's "View the full digest" button deep-links into a child route. The
 * shared page renders the request form, archive and auto-refresh from the
 * server-loaded `account.digests` page data.
 */
export default async function AccountDigestsPage(): Promise<JSX.Element> {
  const { userId } = await requireDigestPageViewer('digest-list');
  // A billing-side failure degrades the request form rather than 500ing the
  // archive; the payer resolution stays inside that boundary.
  const data = await readAccountDigestArchive(userId);

  return (
    <AccountDigestsPageView
      route={{ scope: 'account', page: 'digests' }}
      page={{ kind: 'account.digests', data }}
    />
  );
}
