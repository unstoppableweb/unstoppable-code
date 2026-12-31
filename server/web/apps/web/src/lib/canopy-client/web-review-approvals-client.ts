import type { ReviewApprovalsClient } from '@canopy/app-core';
import { lazyWebSettingsClient } from './lazy-web-settings-client';

const LINK_MARKER_KEY = 'canopy.githubCloud.linkPending';

function hasLinkMarker(): boolean {
  try {
    return window.sessionStorage.getItem(LINK_MARKER_KEY) !== null;
  } catch {
    return false;
  }
}

export function createWebReviewApprovalsClient(
  userId: string,
): ReviewApprovalsClient {
  return {
    readiness: (input) =>
      lazyWebSettingsClient.read(
        'account.github.reviewApprovals.readiness',
        input,
      ),
    startLink: async ({ returnTo }) => {
      const [{ startGitHubIdentityLink }, { WEB_GITHUB_CLOUD_PORTS }] =
        await Promise.all([
          import('@canopy/ui-app/settings/github/use-github-cloud-connection'),
          import('@/components/settings-host/WebGitHubCloudHostProvider'),
        ]);
      return startGitHubIdentityLink({
        client: lazyWebSettingsClient,
        linkGitHubAccount: WEB_GITHUB_CLOUD_PORTS.linkGitHubAccount,
        userId,
        returnTo,
      });
    },
    resumeLink: async () => {
      if (!hasLinkMarker()) return 'none';
      const { resumeGitHubIdentityLink } =
        await import('@canopy/ui-app/settings/github/use-github-cloud-connection');
      return resumeGitHubIdentityLink({
        client: lazyWebSettingsClient,
        userId,
      });
    },
  };
}
