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

/**
 * The web review approvals port (CAN-7162): readiness through the browser
 * settings client, and the GitHub identity link in place through the same
 * marker and callback slot the Settings controller uses. The link modules
 * load on the first link, or on a resume when this tab holds a link marker.
 *
 * `userId` is the signed-in session user (the Settings controller's key), so
 * a link started here and one started in Settings share one marker.
 */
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
      // No link marker in this tab: nothing to resume, so don't load the link
      // modules. Same key as `GITHUB_CLOUD_LINK_MARKER_KEY`, which can't be
      // imported here without loading them.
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
