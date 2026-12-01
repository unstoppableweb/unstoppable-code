import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { OrganizationTranscriptSessionPage } from '@canopy/ui-app/settings/organization/transcripts/OrganizationTranscriptSessionPage';
import { WebMemorySettingsSlots } from '@/components/settings-host/WebMemorySettingsSlots';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { readTranscriptsRouteAccess } from '@/lib/settings/transcripts-page-data';
import { isUuid } from '@/lib/uuid';
import { loadTeamPageData } from '../../../team-page-data';

interface TranscriptSessionPageProps {
  params: Promise<{ orgId: string; sessionId: string }>;
}

/**
 * `/organization/[orgId]/transcripts/sessions/[sessionId]`: one session.
 * Owners only. Page data is the header and the session ID; the transcript
 * loads on mount, so rendering this route never records a view by itself.
 */
export default async function TranscriptSessionPage({
  params,
}: TranscriptSessionPageProps): Promise<JSX.Element> {
  const { orgId, sessionId } = await params;
  if (!isUuid(sessionId)) notFound();
  const [team, access] = await Promise.all([
    loadTeamPageData(orgId),
    readTranscriptsRouteAccess(orgId),
  ]);
  if (access === null) notFound();
  return (
    <WebMemorySettingsSlots>
      <OrganizationTranscriptSessionPage
        route={{
          scope: 'organization',
          organizationId: orgId,
          page: 'transcripts',
          sessionId,
        }}
        page={{
          kind: 'organization.transcripts.session',
          data: { team: toOrganizationTeamPageDto(team), sessionId },
        }}
      />
    </WebMemorySettingsSlots>
  );
}
