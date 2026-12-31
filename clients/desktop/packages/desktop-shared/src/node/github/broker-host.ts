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

export type GitHubBroker = CoreGitHubBroker<GitHubReadClient>;

let provider: (() => GitHubBroker) | null = null;

export function setGitHubBrokerProvider(next: () => GitHubBroker): void {
  provider = next;
}

export const getGitHubBroker = (): GitHubBroker => {
  if (provider === null) throw new Error('No GitHub broker host is registered');
  return provider();
};
