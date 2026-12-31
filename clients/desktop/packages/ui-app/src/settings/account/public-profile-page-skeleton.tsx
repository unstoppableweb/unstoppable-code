'use client';

import type { JSX } from 'react';
import {
  SETTINGS_CONTROL_WIDTH_CLASS,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  TextInput,
  ToggleSwitch,
} from '@canopy/ui-shared/components';

const noop = (): void => undefined;

/**
 * `/account/profile` while its route loads: the Profile section as it reads
 * before a username is claimed (Publish profile, then Username). Light on
 * purpose: the host's loading frame draws it before the page's chunk loads.
 * Which sections follow depends on the profile itself, so they are left out.
 */
export function PublicProfilePageSkeleton(): JSX.Element {
  // `PublicProfileEditor`'s wrapper and its Profile section.
  return (
    <div className="flex flex-col gap-10">
      <SettingsRowsSection title="Profile">
        <Skeleton loading label="Loading your public profile">
          <SettingsRowsGroup>
            <SettingsRowsRow
              label="Publish profile"
              description="Claim a username first, then anyone with the link can see your profile."
              control={
                <ToggleSwitch
                  checked={false}
                  disabled
                  label="Publish profile"
                  onChange={noop}
                />
              }
            />
            <SettingsRowsRow
              label="Username"
              description="Claim a username to publish it and share your work with anyone."
              control={
                <div className="flex items-center gap-2">
                  <div className={SETTINGS_CONTROL_WIDTH_CLASS.wide}>
                    <TextInput
                      density="settings"
                      leading="@"
                      aria-label="Username"
                      placeholder="username"
                      value=""
                      readOnly
                    />
                  </div>
                </div>
              }
            />
          </SettingsRowsGroup>
        </Skeleton>
      </SettingsRowsSection>
    </div>
  );
}
