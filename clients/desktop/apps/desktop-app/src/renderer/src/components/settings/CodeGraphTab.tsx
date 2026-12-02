import type { JSX } from 'react';
import { FilesCodeGraphRows } from './FilesCodeGraphRows';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

/**
 * Settings › Code Graph (section `code-graph`): where code graphs are
 * generated. Its queue stays on Advanced › Diagnostics.
 */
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
