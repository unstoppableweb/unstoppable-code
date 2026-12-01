import type { JSX } from 'react';
import { OrganizationGroupsPage } from '@canopy/ui-app/settings/organization/OrganizationGroupsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamGroupsPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/teams` — the organization's teams (sub-teams) list,
 * viewable by any member. Thin server component: loads/validates via
 * {@link loadTeamPageData}, then renders the shared teams page. Management
 * actions inside the list stay role-gated.
 */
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
