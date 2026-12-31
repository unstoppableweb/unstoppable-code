import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { AccountDigestPage as AccountDigestPageView } from '@canopy/ui-app/settings/digests/AccountDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readAccountDigestDetail } from '@/lib/settings/digest-page-data';

interface AccountDigestPageProps {
  params: Promise<{ digestId: string }>;
}

export default async function AccountDigestPage({
  params,
}: AccountDigestPageProps): Promise<JSX.Element> {
  const { userId } = await requireDigestPageViewer('digest-list');
  const { digestId } = await params;
  const result = await readAccountDigestDetail(userId, digestId);
  if (result.status !== 'ok') {
    notFound();
  }

  return (
    <AccountDigestPageView
      route={{
        scope: 'account',
        page: 'digests',
        digestId: result.data.digest.externalId,
      }}
      page={{ kind: 'account.digest', data: result.data }}
    />
  );
}
