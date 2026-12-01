'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import {
  OrganizationSettingsSlotsProvider,
  type OrganizationSettingsSlots,
} from '@canopy/ui-app/settings/organization/organization-settings-slots';

// Opened from the Personal header's invite, never part of the first screen:
// the shared dialog and its upgrade store load only when one opens.
const PersonalTeamUpgradeDialog = dynamic(
  () =>
    import('./personal-team-upgrade-dialog').then(
      (module) => module.PersonalTeamUpgradeDialog,
    ),
  { ssr: false },
);

/**
 * The web organization pages' inline pieces for the shared organization UI:
 * the Personal-to-team promotion dialog.
 */
export function WebOrganizationSettingsSlots({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const slots = useMemo<OrganizationSettingsSlots>(
    () => ({ PromotionDialog: PersonalTeamUpgradeDialog }),
    [],
  );
  return (
    <OrganizationSettingsSlotsProvider slots={slots}>
      {children}
    </OrganizationSettingsSlotsProvider>
  );
}
