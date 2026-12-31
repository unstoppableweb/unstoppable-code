'use client';

import type { JSX, ReactNode } from 'react';
import type { OrganizationSubTeam } from '@canopy/protocol/settings';

export function TeamSubTeamRow({
  team,
  actions,
}: {
  readonly team: OrganizationSubTeam;
  readonly actions?: ReactNode;
}): JSX.Element {
  return (
    <li
      data-testid="team-subteam-row"
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="truncate text-s font-medium fg-primary">{team.name}</p>
        <p className="text-xs fg-secondary">
          {team.memberCount} {team.memberCount === 1 ? 'member' : 'members'}
        </p>
      </div>
      {actions}
    </li>
  );
}
