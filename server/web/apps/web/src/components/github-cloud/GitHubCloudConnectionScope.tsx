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

/**
 * The chat surfaces' GitHub for cloud scope (Add project, the Repository
 * settings tab). The shared scope reads the web settings host, which the
 * root layout mounts for every route, and its GitHub host, which the
 * signed-in layout mounts, so this adds nothing there. Where either is
 * missing (a surface outside the signed-in layout, an isolated root, a
 * component test), the same constant web host is mounted here, so it still
 * runs the in-place GitHub link exactly as on the page.
 */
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
