import type { JSX } from 'react';
import { OrganizationStatisticsPage } from '@canopy/ui-app/settings/organization/OrganizationStatisticsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamStatisticsPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/statistics` — the organization usage & cost dashboard. Thin server
 * component: loads/validates via {@link loadTeamPageData}, then renders the
 * shared statistics page. The tab gates its own content on the viewer's
 * `canViewUsageStats`.
 */
export default async function TeamStatisticsPage({
  params,
}: TeamStatisticsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const data = await loadTeamPageData(orgId, { allowPersonal: true });

  return (
    <OrganizationStatisticsPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'statistics',
      }}
      page={{
        kind: 'organization.statistics',
        data: toOrganizationTeamPageDto(data),
      }}
    />
  );
}
