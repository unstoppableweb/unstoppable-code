import type { GitHubBroker as CoreGitHubBroker } from '@canopy/core-runtime/node/github/broker/broker';
import type { GitHubReadClient } from '@canopy/core-runtime/node/github/daemon-github-broker';

export type {
  GitHubBrokerRequestOptions,
  GitHubBrokerResult,
  GitHubQuotaSnapshot,
  GitHubRateLimitResource,
  GitHubRawResponse,
} from '@canopy/core-runtime/node/github/broker/broker';
export * from '@canopy/core-runtime/node/github/broker/errors';

/**
 * The core broker as the reads here use it: they call nothing but the
 * client's `request('POST /graphql', { query, variables })`, which
 * broker-host-read-client.test.ts pins. Electron main's Octokit client and
 * the daemon's GraphQL-only client both serve that.
 */
export type GitHubBroker = CoreGitHubBroker<GitHubReadClient>;

let provider: (() => GitHubBroker) | null = null;

/**
 * Each host (Electron main, the daemon) names the broker its pull request
 * reads use. The provider runs on every read, so a host may build its broker
 * lazily and replace it in tests.
 */
export function setGitHubBrokerProvider(next: () => GitHubBroker): void {
  provider = next;
}

/** The registered host's broker; throws until a host registers one. */
export const getGitHubBroker = (): GitHubBroker => {
  if (provider === null) throw new Error('No GitHub broker host is registered');
  return provider();
};
