import type { JSX } from 'react';
import { OrganizationMemberPage } from '@canopy/ui-app/settings/organization/OrganizationMemberPage';
import { loadMemberProfilePageData } from './member-profile-page-data';

interface MemberProfileRouteProps {
  params: Promise<{ orgId: string; userId: string }>;
}

/**
 * `/organization/[orgId]/members/[userId]` — a read-only member profile, viewable by
 * any org member. Thin server component: resolves/validates via
 * {@link loadMemberProfilePageData}, then renders the shared member profile
 * page. The usage stats block inside is gated by the org's existing
 * `usageStatsMinRole` setting.
 */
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
