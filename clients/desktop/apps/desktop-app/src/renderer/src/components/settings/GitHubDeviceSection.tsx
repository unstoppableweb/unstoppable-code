import type { JSX } from 'react';
import { ProviderAuthPanel } from '@/components/auth/ProviderAuthPanel';
import { SettingsGroup, SettingsSection } from './SettingsLayout';

/**
 * GitHub on this computer: the GitHub CLI or token sign-in this computer's
 * Git and agents push, pull and open pull requests with, and its login
 * method. A different connection from GitHub in the cloud (the linked
 * account the Git page shows under it), so a section of its own.
 */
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
