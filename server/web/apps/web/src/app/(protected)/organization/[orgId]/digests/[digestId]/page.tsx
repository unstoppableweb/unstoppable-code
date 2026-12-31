import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationDigestPage } from '@canopy/ui-app/settings/digests/OrganizationDigestPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readOrganizationDigestPageData } from '@/lib/settings/digest-page-data';
import { loadTeamPageData } from '../../team-page-data';

interface OrgDigestPageProps {
  params: Promise<{ orgId: string; digestId: string }>;
}

export default async function OrgDigestPage({
  params,
}: OrgDigestPageProps): Promise<JSX.Element> {
  const { orgId, digestId } = await params;
  const [{ userId }, team] = await Promise.all([
    requireDigestPageViewer('org-digest-list'),
    loadTeamPageData(orgId),
  ]);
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
