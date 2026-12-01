import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationProjectsPage } from '@canopy/ui-app/settings/organization/OrganizationProjectsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

interface TeamProjectsPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function TeamProjectsPage({
  params,
}: TeamProjectsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const data = await loadTeamPageData(orgId);

  if (!data.projectsEnabled) notFound();

  return (
    <OrganizationProjectsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'projects' }}
      page={{
        kind: 'organization.projects',
        data: toOrganizationTeamPageDto(data),
      }}
    />
  );
}
