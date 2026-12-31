'use client';

import type { JSX, ReactNode } from 'react';
import { gitHubCloudRepositoryRoutePath } from '@canopy/ui-app/settings/github/github-cloud-api';
import {
  GitHubCloudHostProvider,
  type GitHubCloudHostPorts,
  type GitHubCloudLinkRequest,
  type GitHubCloudLinkStart,
} from '@canopy/ui-app/settings/github/github-cloud-host';
import { fetchBackendUrl } from '@/lib/backend-api/base';

async function linkGitHubAccount({
  callbackPath,
  errorCallbackPath,
}: GitHubCloudLinkRequest): Promise<GitHubCloudLinkStart> {
  const [{ authClient }, { absoluteFrontendAuthCallback }] = await Promise.all([
    import('@/lib/auth-client'),
    import('@/lib/account-api-contracts'),
  ]);
  const origin = window.location.origin;
  const result = await authClient.linkSocial({
    provider: 'github',
    callbackURL: absoluteFrontendAuthCallback(callbackPath, origin),
    errorCallbackURL: absoluteFrontendAuthCallback(errorCallbackPath, origin),
    disableRedirect: true,
  });
  if (result.error) return { ok: false };
  return { ok: true, url: result.data.url ? result.data.url : null };
}

export const WEB_GITHUB_CLOUD_PORTS: GitHubCloudHostPorts = {
  linkGitHubAccount,
  repositories: {
    request: (route, signal) =>
      fetchBackendUrl(gitHubCloudRepositoryRoutePath(route), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal,
      }),
  },
};

export function WebGitHubCloudHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <GitHubCloudHostProvider ports={WEB_GITHUB_CLOUD_PORTS}>
      {children}
    </GitHubCloudHostProvider>
  );
}
