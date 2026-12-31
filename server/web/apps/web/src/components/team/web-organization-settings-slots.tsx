'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import {
  OrganizationSettingsSlotsProvider,
  type OrganizationSettingsSlots,
} from '@canopy/ui-app/settings/organization/organization-settings-slots';

const PersonalTeamUpgradeDialog = dynamic(
  () =>
    import('./personal-team-upgrade-dialog').then(
      (module) => module.PersonalTeamUpgradeDialog,
    ),
  { ssr: false },
);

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
