import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationTranscriptsPage } from '@canopy/ui-app/settings/organization/transcripts/OrganizationTranscriptsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { readTranscriptsRouteAccess } from '@/lib/settings/transcripts-page-data';
import { loadTeamPageData } from '../../team-page-data';

interface TranscriptsAccessPageProps {
  params: Promise<{ orgId: string }>;
}

/**
 * `/organization/[orgId]/transcripts/access`: the Access history view. Owners only; anyone
 * else gets not found. The rows load through the settings operations.
 */
export default async function TranscriptsAccessPage({
  params,
}: TranscriptsAccessPageProps): Promise<JSX.Element> {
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
        transcriptsView: 'access',
      }}
      page={{
        kind: 'organization.transcripts',
        data: {
          team: toOrganizationTeamPageDto(team),
          view: 'access',
          storageAvailable: access.storageAvailable,
        },
      }}
    />
  );
}
