'use client';

import type { JSX } from 'react';
import {
  GitHubCloudConnectionScope as SharedGitHubCloudConnectionScope,
  type GitHubCloudConnectionScopeProps,
} from '@canopy/ui-app/settings/github/GitHubCloudConnectionScope';
import { useGitHubCloudRepositoryTransport } from '@canopy/ui-app/settings/github/github-cloud-host';
import { useOptionalSettingsHost } from '@canopy/ui-app/settings/host';
import { WebGitHubCloudHostProvider } from '@/components/settings-host/WebGitHubCloudHostProvider';
import { WebSettingsHostProvider } from '@/components/settings-host/WebSettingsHostProvider';

export type { GitHubCloudConnectionScopeProps };

export function GitHubCloudConnectionScope(
  props: GitHubCloudConnectionScopeProps,
): JSX.Element {
  const hasSettingsHost = useOptionalSettingsHost() !== null;
  const hasGitHubHost = useGitHubCloudRepositoryTransport() !== null;
  let scope = <SharedGitHubCloudConnectionScope {...props} />;
  if (!hasGitHubHost)
    scope = <WebGitHubCloudHostProvider>{scope}</WebGitHubCloudHostProvider>;
  return hasSettingsHost ? (
    scope
  ) : (
    <WebSettingsHostProvider>{scope}</WebSettingsHostProvider>
  );
}
