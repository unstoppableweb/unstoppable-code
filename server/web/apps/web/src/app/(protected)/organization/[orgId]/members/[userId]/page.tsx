import type { JSX } from 'react';
import { OrganizationMemberPage } from '@canopy/ui-app/settings/organization/OrganizationMemberPage';
import { loadMemberProfilePageData } from './member-profile-page-data';

interface MemberProfileRouteProps {
  params: Promise<{ orgId: string; userId: string }>;
}

export default async function MemberProfileRoute({
  params,
}: MemberProfileRouteProps): Promise<JSX.Element> {
  const { orgId, userId } = await params;
  const data = await loadMemberProfilePageData(orgId, userId);

  return (
    <OrganizationMemberPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'members',
        userId,
      }}
      page={{ kind: 'organization.member', data }}
    />
  );
}
