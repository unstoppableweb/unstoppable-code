'use client';

import type { JSX } from 'react';
import { ControlButton, Stack } from '@canopy/ui-shared/components';
import type { OrganizationSummary } from '@canopy/protocol/settings';
import { OrganizationLogo } from './OrganizationLogo';
import { ROLE_LABEL } from './team-role-label';

/**
 * One organization the viewer belongs to, opening its settings. Kept apart
 * from `TeamPanel` so the list's loading skeleton draws the same row
 * without loading the panel.
 */
export function OrganizationRow({
  org,
  onOpen,
}: {
  org: OrganizationSummary;
  onOpen: () => void;
}): JSX.Element {
  return (
    <ControlButton
      data-settings-control="row"
      onClick={onOpen}
      data-testid="team-panel-org"
      presentation="capability-trigger"
      appearance={{ layout: 'inline' }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <OrganizationLogo name={org.name} logoUrl={org.logoUrl} size="xl" />
        <Stack gap="tight" className="min-w-0">
          <span className="truncate text-s font-medium fg-primary">
            {org.name}
          </span>
          <p className="text-xs fg-secondary">
            {ROLE_LABEL[org.role]} · {org.memberCount}{' '}
            {org.memberCount === 1 ? 'member' : 'members'} · {org.subTeamCount}{' '}
            {org.subTeamCount === 1 ? 'team' : 'teams'}
          </p>
        </Stack>
      </div>
      <span className="text-s font-medium fg-accent">Open</span>
    </ControlButton>
  );
}
