import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationDigestsPage } from '@canopy/ui-app/settings/digests/OrganizationDigestsPage';
import { requireDigestPageViewer } from '@/lib/digests/digest-page-viewer';
import { readOrganizationDigestArchive } from '@/lib/settings/digest-page-data';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface OrgDigestsPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function OrgDigestsPage({
  params,
}: OrgDigestsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [{ userId }, team] = await Promise.all([
    requireDigestPageViewer('org-digest-list'),
    loadTeamPageData(orgId),
  ]);

  const archive = await readOrganizationDigestArchive(userId, orgId, team);
  if (archive.status !== 'ok') {
    notFound();
  }

  return (
    <OrganizationDigestsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'digests' }}
      page={{
        kind: 'organization.digests',
        data: { ...toOrganizationTeamPageDto(team), archive: archive.data },
      }}
    />
  );
}
