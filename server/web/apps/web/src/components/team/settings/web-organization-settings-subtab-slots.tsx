'use client';

import type { JSX, ReactNode } from 'react';
import {
  OrganizationSettingsSubtabSlotsProvider,
  type OrganizationSettingsSubtabSlots,
} from '@canopy/ui-app/settings/organization/settings/organization-settings-subtab-slots';
import { TeamExternalAgentsSection } from '../team-external-agents-section';

const WEB_ORGANIZATION_SETTINGS_SUBTAB_SLOTS: OrganizationSettingsSubtabSlots =
  {
    followGitHubInstallUrl: (url) => {
      window.location.href = url;
    },
    renderExternalAgentsPolicy: (detail) => (
      <TeamExternalAgentsSection detail={detail} externalAgentsEnabled />
    ),
  };

export function WebOrganizationSettingsSubtabSlots({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <OrganizationSettingsSubtabSlotsProvider
      slots={WEB_ORGANIZATION_SETTINGS_SUBTAB_SLOTS}
    >
      {children}
    </OrganizationSettingsSubtabSlotsProvider>
  );
}
