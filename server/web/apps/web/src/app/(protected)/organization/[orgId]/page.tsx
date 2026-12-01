import type { JSX } from 'react';
import { OrganizationFeedPage } from '@canopy/ui-app/settings/organization/OrganizationFeedPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from './team-page-data';

interface TeamOrgPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]` — the organization's activity feed (the primary
 * view). Thin server component: loads/validates via {@link loadTeamPageData},
 * then renders the shared feed page. The page still honors the one-shot
 * `?joined=1` flag, but the invite accept route (`/invite/[code]/accept`) no
 * longer sets it: a redemption now lands on `/chat` (CAN-8240).
 */
export default async function TeamOrgPage({
  params,
}: TeamOrgPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const data = await loadTeamPageData(orgId, { allowPersonal: true });

  return (
    <OrganizationFeedPage
      route={{ scope: 'organization', organizationId: orgId, page: 'feed' }}
      page={{
        kind: 'organization.feed',
        data: toOrganizationTeamPageDto(data),
      }}
    />
  );
}
