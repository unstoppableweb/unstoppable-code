'use client';

import type { JSX } from 'react';
import { SettingsRowsSection } from '@canopy/ui-shared/components';
import type { SettingsPageProps } from '../pages/page-props';
import { useGitSettingsSlots } from './git-settings-slots';
import { GitHubCloudSettings } from './GitHubCloudSettings';

/**
 * `/account/git` (Git): GitHub in the cloud, the linked account cloud
 * projects and AI review approvals use, with its app install, driven by the
 * page's one connection controller (which also handles a GitHub callback
 * that landed here, `github_cloud=...`). Desktop leads with GitHub on this
 * computer, its own sign-in for Git and agents (`GitSettingsSlots`), and
 * shows its Git settings below the page. The two are different connections,
 * often to the same account, so each has its section and says what it is
 * for.
 */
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
