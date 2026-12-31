import type { GitHubMergeQueueRequest } from '@canopy/desktop-shared/types/github';
import { setGitHubBrokerProvider } from '@canopy/desktop-shared/node/github/broker-host';
import { toQueueRef } from '@canopy/desktop-shared/node/github/merge-queue-read-model';
import { getGitHubBroker } from './github-broker';

setGitHubBrokerProvider(getGitHubBroker);

export * from '@canopy/desktop-shared/node/github/merge-queue-read-model';

/** Legacy IPC validation, before canonical envelope validation. */
export function validateGitHubMergeQueueRequest(
  request: GitHubMergeQueueRequest,
): void {
  toQueueRef(request);
}
