import { BRAND } from '@canopy/brand/current';
import { executeCanopyToolPullRequestStatus } from '@canopy/execution-engine/node/canopy-tools/pull-request-status';
import type { CanopyToolTextResult } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import { getGitHubPullRequestStatus } from '../lib/github-pr-read-model';

export function executeGetGitHubPullRequestStatus(
  rawArgs: unknown,
  options: { signal?: AbortSignal; now?: () => number } = {},
): Promise<CanopyToolTextResult> {
  return executeCanopyToolPullRequestStatus(rawArgs, {
    ...options,
    appName: BRAND.displayName,
    read: (ref, signal) =>
      getGitHubPullRequestStatus(ref, {
        priority: 'interactive',
        caller: 'agent-pr-status',
        ...(signal ? { signal } : {}),
      }),
  });
}
