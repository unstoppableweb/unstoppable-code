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

/**
 * The web GitHub host for the shared "GitHub for cloud" UI: in-place GitHub
 * linking through Better Auth and the repository listing routes, exactly as
 * the web controller always ran them.
 *
 * - Linking calls `authClient.linkSocial` with redirects disabled and both
 *   callback URLs on this page's frontend origin, and hands back the provider
 *   URL; the shared controller follows it in this tab only while its flow is
 *   still current. The Better Auth client loads on the first link.
 * - Repository routes go through `fetchBackendUrl` (session cookie included,
 *   split deployment prefix applied, never cached), so the shared client
 *   reads their typed envelope and `Retry-After` itself.
 *
 * Mounted once from the account layout (Integrations); the ports are
 * constant.
 */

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

/** Also the in-place link behind the web "Link GitHub" calls to action. */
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
