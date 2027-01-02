import type { JSX } from 'react';
import { ProviderAuthPanel } from '@/components/auth/ProviderAuthPanel';
import { SettingsGroup, SettingsSection } from './SettingsLayout';

export function GitHubDeviceSection(): JSX.Element {
  return (
    <SettingsSection
      title="GitHub on this computer"
      description="Git and agents on this computer use this sign-in."
      dataTestId="settings-git-github-device"
    >
      <SettingsGroup>
        <ProviderAuthPanel provider="github" layout="card" />
      </SettingsGroup>
    </SettingsSection>
  );
}
