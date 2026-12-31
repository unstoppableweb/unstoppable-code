'use client';

import type { JSX, ReactNode } from 'react';
import type {
  OrganizationTeamPageData,
  OrganizationTranscriptView,
} from '@canopy/protocol/settings';
import { useSettingsRouter } from '../../host';
import { TeamPage } from '../team-page';
import { teamPagePropsFromData } from '../team-page-props';
import { transcriptsViewHref } from './transcripts-format';
import { TranscriptViewFrame } from './transcripts-views-parts';

export interface OrganizationTranscriptsLayoutProps {
  readonly team: OrganizationTeamPageData;
  readonly view: OrganizationTranscriptView;
  readonly children: ReactNode;
}

export function OrganizationTranscriptsLayout({
  team,
  view,
  children,
}: OrganizationTranscriptsLayoutProps): JSX.Element {
  const router = useSettingsRouter();
  const orgId = team.detail.id;
  return (
    <TeamPage
      key={orgId}
      {...teamPagePropsFromData(team)}
      activeTab="transcripts"
      transcriptsContent={
        <TranscriptViewFrame
          view={view}
          onViewChange={(next): void =>
            router.push(transcriptsViewHref(orgId, next))
          }
        >
          {children}
        </TranscriptViewFrame>
      }
    />
  );
}
