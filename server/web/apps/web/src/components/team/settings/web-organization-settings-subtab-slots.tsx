'use client';

import type { JSX, ReactNode } from 'react';
import {
  OrganizationSettingsSubtabSlotsProvider,
  type OrganizationSettingsSubtabSlots,
} from '@canopy/ui-app/settings/organization/settings/organization-settings-subtab-slots';
import { TeamExternalAgentsSection } from '../team-external-agents-section';

/**
 * The web behavior for the shared organization Settings pages:
 *
 * - Connecting the organization GitHub App navigates this tab to GitHub's
 *   install flow; its Setup-URL callback returns to Settings with a
 *   `?github=` status.
 * - Settings → Policies shows the External agents card, because only the web
 *   serves the hosted MCP servers. The shared section has already checked
 *   the flag and the owner predicate before it renders this slot.
 *
 * Mounted once from the organization layout; the slots are
 * constant.
 */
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
