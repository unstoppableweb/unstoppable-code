'use client';

import type { JSX } from 'react';
import type { OrganizationSubTeam } from '@canopy/protocol/settings';
import { Skeleton } from '@canopy/ui-shared/components';
import { SETTINGS_GROUP_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { TeamSubTeamRow } from './team-subteam-row';

const SAMPLE_TEAMS: readonly OrganizationSubTeam[] = [
  { id: 'sample-team-1', name: 'Sample team', memberCount: 4 },
  { id: 'sample-team-2', name: 'Another team', memberCount: 3 },
  { id: 'sample-team-3', name: 'Third team', memberCount: 2 },
];

export function OrganizationGroupsLoadingBody(): JSX.Element {
  return (
    <section className="flex flex-col gap-4">
      <Skeleton
        loading
        label="Loading teams"
        testId="settings-skeleton-list"
        className="w-full"
      >
        <ul className={SETTINGS_GROUP_CLASS}>
          {SAMPLE_TEAMS.map((team) => (
            <TeamSubTeamRow key={team.id} team={team} />
          ))}
        </ul>
      </Skeleton>
    </section>
  );
}
