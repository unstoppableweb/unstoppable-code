import type { JSX } from 'react';
import { OrganizationMembersPage } from '@canopy/ui-app/settings/organization/OrganizationMembersPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamMembersPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/members` — the organization members list, viewable by any member.
 * Thin server component: loads/validates via {@link loadTeamPageData}, then
 * renders the shared members page. Management actions inside the list stay
 * role-gated; the page reads `?invite=1` (the post-create redirect, the empty
 * feed's "Invite teammates") to open the invite dialog on arrival.
 */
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
