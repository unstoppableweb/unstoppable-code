import type { JSX } from 'react';
import { FilesCodeGraphRows } from './FilesCodeGraphRows';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

export function CodeGraphTab(): JSX.Element {
  return (
    <SettingsPage title="Code Graph" dataTestId="settings-tab-code-graph">
      <SettingsSection>
        <SettingsGroup>
          <FilesCodeGraphRows />
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}
