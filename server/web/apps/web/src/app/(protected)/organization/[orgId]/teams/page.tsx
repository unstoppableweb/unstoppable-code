import type { JSX } from 'react';
import { OrganizationGroupsPage } from '@canopy/ui-app/settings/organization/OrganizationGroupsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamGroupsPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function TeamGroupsPage({
  params,
}: TeamGroupsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const data = await loadTeamPageData(orgId);

  return (
    <OrganizationGroupsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'groups' }}
      page={{
        kind: 'organization.groups',
        data: toOrganizationTeamPageDto(data),
      }}
    />
  );
}
