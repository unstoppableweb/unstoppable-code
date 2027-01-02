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

export function PublicProfilePageSkeleton(): JSX.Element {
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
