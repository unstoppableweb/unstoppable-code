import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { AccountDigestPage as AccountDigestPageView } from '@canopy/ui-app/settings/digests/AccountDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readAccountDigestDetail } from '@/lib/settings/digest-page-data';

interface AccountDigestPageProps {
  params: Promise<{ digestId: string }>;
}

/**
 * `/account/digests/[digestId]` — the full report, decrypted server-side. The
 * read service scopes the lookup to the viewer's own digests and raises
 * `DigestReadError(404)` otherwise, so a guessed external id is
 * indistinguishable from a missing one.
 */
export default async function AccountDigestPage({
  params,
}: AccountDigestPageProps): Promise<JSX.Element> {
  const { userId } = await requireDigestPageViewer('digest-list');
  const { digestId } = await params;
  // The digest read is the authoritative answer to whether this digest is
  // visible; its scoping rejection is a 404. The owner's current organizations
  // and this digest's per-org feature state ride along (personal digests only
  // — the org digest detail page keeps the link-only popover).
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
