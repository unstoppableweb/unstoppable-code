import type { JSX } from 'react';
import { OrganizationMembersPage } from '@canopy/ui-app/settings/organization/OrganizationMembersPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamMembersPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function TeamMembersPage({
  params,
}: TeamMembersPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const data = await loadTeamPageData(orgId);

  return (
    <OrganizationMembersPage
      route={{ scope: 'organization', organizationId: orgId, page: 'members' }}
      page={{
        kind: 'organization.members',
        data: toOrganizationTeamPageDto(data),
      }}
    />
  );
}
