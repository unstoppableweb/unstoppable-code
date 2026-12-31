import type { JSX } from 'react';
import { AccountDigestsPage as AccountDigestsPageView } from '@canopy/ui-app/settings/digests/AccountDigestsPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readAccountDigestArchive } from '@/lib/settings/digest-page-data';

export default async function AccountDigestsPage(): Promise<JSX.Element> {
  const { userId } = await requireDigestPageViewer('digest-list');
  const data = await readAccountDigestArchive(userId);

  return (
    <AccountDigestsPageView
      route={{ scope: 'account', page: 'digests' }}
      page={{ kind: 'account.digests', data }}
    />
  );
}
