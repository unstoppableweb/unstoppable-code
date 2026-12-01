import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationTranscriptsPage } from '@canopy/ui-app/settings/organization/transcripts/OrganizationTranscriptsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { readTranscriptsRouteAccess } from '@/lib/settings/transcripts-page-data';
import { loadTeamPageData } from '../../team-page-data';

interface TranscriptsExportsPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/transcripts/exports`: the Exports view. Owners only; anyone
 * else gets not found. The rows load through the settings operations.
 */
export default async function TranscriptsExportsPage({
  params,
}: TranscriptsExportsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [team, access] = await Promise.all([
    loadTeamPageData(orgId),
    readTranscriptsRouteAccess(orgId),
  ]);
  if (access === null) notFound();
  return (
    <OrganizationTranscriptsPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'transcripts',
        transcriptsView: 'exports',
      }}
      page={{
        kind: 'organization.transcripts',
        data: {
          team: toOrganizationTeamPageDto(team),
          view: 'exports',
          storageAvailable: access.storageAvailable,
        },
      }}
    />
  );
}
