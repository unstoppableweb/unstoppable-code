'use client';

import type { JSX } from 'react';
import { SettingsRowsSection } from '@canopy/ui-shared/components';
import type { SettingsPageProps } from '../pages/page-props';
import { useGitSettingsSlots } from './git-settings-slots';
import { GitHubCloudSettings } from './GitHubCloudSettings';

export function AccountGitPage({
  page,
}: SettingsPageProps<'account.git'>): JSX.Element {
  const { GitHubDeviceSection } = useGitSettingsSlots();
  return (
    <div className="flex flex-col gap-10">
      {GitHubDeviceSection ? <GitHubDeviceSection /> : null}
      <SettingsRowsSection
        title="GitHub in the cloud"
        description="Cloud projects and AI review approvals use this linked account."
        dataTestId="git-github-account"
      >
        <GitHubCloudSettings userId={page.data.userId} />
      </SettingsRowsSection>
    </div>
  );
}
