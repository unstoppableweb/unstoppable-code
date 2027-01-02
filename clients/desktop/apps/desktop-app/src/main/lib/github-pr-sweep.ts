import {
  buildPullRequestSweepDocuments,
  decodePullRequestSweepResponse,
  isGraphQlRateLimited,
  type BranchPullRequestLookup,
  type PullRequestSweepRemote,
} from '@canopy/core-runtime/node/github/pr-sweep';
import {
  type GitHubBrokerError,
  GitHubGraphQlRateLimitError,
  isGitHubBrokerError,
} from '@canopy/core-runtime/node/github/broker/errors';
import type { GitHubHeaders } from '@canopy/core-runtime/node/github/broker/rate-limit';
import type { GitHubClient } from './github-client';

export {
  planPullRequestRead,
  type BranchPullRequestLookup,
  type PullRequestFingerprint,
  type SweptPullRequest,
} from '@canopy/core-runtime/node/github/pr-sweep';
export { emitPullRequestSwept } from '@canopy/desktop-shared/node/github/pull-request-swept';

export function isGitHubRateLimitError(
  error: unknown,
): error is GitHubBrokerError {
  return isGitHubBrokerError(error) && error.code === 'rate_limited';
}

export async function fetchPullRequestSweep(
  client: GitHubClient,
  remote: PullRequestSweepRemote,
  branches: readonly string[],
): Promise<Map<string, BranchPullRequestLookup>> {
  const lookups = new Map<string, BranchPullRequestLookup>();
  for (const document of buildPullRequestSweepDocuments(remote, branches)) {
    try {
      const response = await client.enqueue(
        async (
          octokit,
        ): Promise<{
          status: number;
          headers: GitHubHeaders;
          data: unknown;
        }> => {
          const route: string = 'POST /graphql';
          const raw = await octokit.request(route, {
            query: document.query,
            variables: document.variables,
          });
          const body: unknown = raw.data;
          if (isGraphQlRateLimited(body)) {
            throw new GitHubGraphQlRateLimitError(raw.headers);
          }
          return { status: raw.status, headers: raw.headers, data: body };
        },
        'normal',
        {
          operation: 'read',
          idempotency: 'safe',
          resource: 'graphql',
          caller: 'pr-poller',
        },
      );
      decodePullRequestSweepResponse(
        response.data,
        document,
        remote.owner,
      ).forEach((lookup, branch) => lookups.set(branch, lookup));
    } catch (error) {
      if (isGitHubRateLimitError(error)) throw error;
      for (const branch of document.branches) {
        lookups.set(branch, { kind: 'unresolved' });
      }
    }
  }
  return lookups;
}
