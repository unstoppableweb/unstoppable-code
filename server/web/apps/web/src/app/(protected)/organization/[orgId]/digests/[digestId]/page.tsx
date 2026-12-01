import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationDigestPage } from '@canopy/ui-app/settings/digests/OrganizationDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readOrganizationDigestPageData } from '@/lib/settings/digest-page-data';
import { loadTeamPageData } from '../../team-page-data';

interface OrgDigestPageProps {
  params: Promise<{ orgId: string; digestId: string }>;
}

/**
 * `/organization/[orgId]/digests/[digestId]` — the full org report, decrypted
 * server-side and scoped to the viewer's membership by `getOrgDigest`. The
 * shared page renders the lapsed notice, the report, sharing and navigation
 * from the `organization.digest` page data.
 */
export default async function OrgDigestPage({
  params,
}: OrgDigestPageProps): Promise<JSX.Element> {
  const { orgId, digestId } = await params;
  const [{ userId }, team] = await Promise.all([
    requireDigestPageViewer('org-digest-list'),
    loadTeamPageData(orgId),
  ]);
  // The read is shared with the hosted settings endpoint
  // (`organization.digest` page data). A lapsed org reads no report.
  const result = await readOrganizationDigestPageData(
    userId,
    orgId,
    digestId,
    team,
  );
  if (result.status !== 'ok') {
    notFound();
  }

  return (
    <OrganizationDigestPage
      route={{
        scope: 'organization',
        organizationId: result.data.organization.id,
        page: 'digests',
        digestId,
      }}
      page={{ kind: 'organization.digest', data: result.data }}
    />
  );
}
