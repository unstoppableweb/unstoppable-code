import {
  GitHubRequestError,
  type GitHubMergePolicy,
  type GitHubPullRequestRef,
  type GitHubRepositoryRef,
} from '@canopy/core-runtime/node/github/request-handle';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readPrMergeQueueMembership } from '../../lib/pr-merge-queue';
import type { MergePrRepoOutcome, PrMergeMethod } from '../../types/github';
import type { GitHubClient } from './pull-request-client';

// The direct pull request merge and its merge policy read (CAN-4109), moved
// from Electron main so the daemon serves core.pullRequest.merge with the same
// writer. Each host passes the GitHub client it sends with.

export const PR_MERGE_RETRY_DELAYS_MS = [
  2000, 4000, 8000, 16000, 32000, 32000, 32000, 32000,
] as const;

interface MergeQueueEntryGraphQl {
  position: number | null;
  state: string | null;
}

// The merge queue fields ride on the first page of the review-thread query so
// open PRs pay for one GraphQL call. `isMergeQueueEnabled` reports whether the
// PR's base branch requires a merge queue; the entry id and timeline feed the
// merge queue hook triggers.

interface MergeQueueStateGraphQlResponse {
  repository: {
    pullRequest: {
      id: string;
      isMergeQueueEnabled: boolean;
      isInMergeQueue: boolean;
      mergeQueueEntry: MergeQueueEntryGraphQl | null;
    } | null;
  } | null;
}

const MERGE_QUEUE_STATE_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        id
        isMergeQueueEnabled
        isInMergeQueue
        mergeQueueEntry {
          position
          state
        }
      }
    }
  }
`;

interface EnqueuePullRequestGraphQlResponse {
  enqueuePullRequest: {
    mergeQueueEntry: MergeQueueEntryGraphQl | null;
  } | null;
}

/**
 * A merge queue entry GitHub answered, with every member it sent, or `null`
 * when it sent none; a position or state of another type reads as absent.
 */
function mergeQueueEntryOf(value: unknown): MergeQueueEntryGraphQl | null {
  if (!isRecord(value)) return null;
  return {
    ...value,
    position: typeof value.position === 'number' ? value.position : null,
    state: typeof value.state === 'string' ? value.state : null,
  };
}

/** The merge queue state query's answer, as its reader below uses it. */
function mergeQueueStateResponseOf(
  data: unknown,
): MergeQueueStateGraphQlResponse {
  if (!isRecord(data) || !isRecord(data.repository))
    return { repository: null };
  const pullRequest = data.repository.pullRequest;
  if (!isRecord(pullRequest) || typeof pullRequest.id !== 'string')
    return { repository: { pullRequest: null } };
  return {
    repository: {
      pullRequest: {
        id: pullRequest.id,
        isMergeQueueEnabled: pullRequest.isMergeQueueEnabled === true,
        isInMergeQueue: pullRequest.isInMergeQueue === true,
        mergeQueueEntry: mergeQueueEntryOf(pullRequest.mergeQueueEntry),
      },
    },
  };
}

/** The enqueue mutation's answer, as the enqueue below uses it. */
function enqueueResponseOf(data: unknown): EnqueuePullRequestGraphQlResponse {
  if (!isRecord(data) || !isRecord(data.enqueuePullRequest))
    return { enqueuePullRequest: null };
  return {
    enqueuePullRequest: {
      mergeQueueEntry: mergeQueueEntryOf(
        data.enqueuePullRequest.mergeQueueEntry,
      ),
    },
  };
}

const ENQUEUE_PULL_REQUEST_MUTATION = `
  mutation ($pullRequestId: ID!, $expectedHeadOid: GitObjectID) {
    enqueuePullRequest(
      input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }
    ) {
      mergeQueueEntry {
        position
        state
      }
    }
  }
`;

interface MergeQueueState {
  queueRequired: boolean;
  pullRequestId: string;
  isInMergeQueue: boolean;
  position: number | null;
  state: string | null;
}

/**
 * Read whether a PR's base branch requires a merge queue and whether the PR is
 * already queued. Returns `undefined` on any GraphQL error so callers treat
 * the queue state as unknown.
 */
async function fetchMergeQueueState(
  client: GitHubClient,
  remote: { owner: string; repo: string },
  prNumber: number,
): Promise<MergeQueueState | undefined> {
  try {
    const response = await client.enqueue(
      (octokit) =>
        octokit
          .graphql(MERGE_QUEUE_STATE_QUERY, {
            owner: remote.owner,
            repo: remote.repo,
            number: prNumber,
          })
          .then(mergeQueueStateResponseOf),
      'high',
      { operation: 'read', idempotency: 'safe', resource: 'graphql' },
    );
    const pullRequest = response.repository?.pullRequest;
    if (!pullRequest || typeof pullRequest.id !== 'string') {
      return undefined;
    }
    const entry = pullRequest.mergeQueueEntry ?? null;
    return {
      queueRequired: pullRequest.isMergeQueueEnabled === true,
      pullRequestId: pullRequest.id,
      isInMergeQueue: readPrMergeQueueMembership(pullRequest).inQueue,
      position: typeof entry?.position === 'number' ? entry.position : null,
      state: typeof entry?.state === 'string' ? entry.state : null,
    };
  } catch {
    return undefined;
  }
}

// GitHub rejects a direct merge into a branch that requires a merge queue.
function isMergeQueueRequiredError(error: unknown): boolean {
  return /\bmerge queue\b/i.test(collectErrorText(error).join('\n'));
}

function isHeadChangedEnqueueError(error: unknown): boolean {
  const text = collectErrorText(error).join('\n');
  return (
    /\bexpected ?head ?(?:oid|sha)\b/i.test(text) ||
    /\bhead (?:oid|sha|commit)\b[^\n]*\b(?:match|changed|differ)/i.test(text)
  );
}

interface RepoMergeMethodCapabilities {
  allowMergeCommit: boolean;
  allowSquashMerge: boolean;
  allowRebaseMerge: boolean;
}

interface MergePrForRepoOptions {
  /** Pins compatibility fallbacks to the repository their dispatcher verified. */
  verifiedRepository?: GitHubRepositoryRef;
  retryDelaysMs?: readonly number[];
  strategy?: PrMergeMethod;
  allowEnqueue?: false;
  /** A direct canonical merge consumes the policy its handler just verified. */
  policy?: GitHubMergePolicy;
  /** Replaces the REST verification with the canonical full read, when available. */
  verify?: () => Promise<boolean | null>;
}

interface PullMergeResponse {
  data: {
    merged: boolean;
    message?: string | null;
    sha?: string | null;
  };
}

/**
 * Resolve the merge method to use for a repo, matching the repo's settings.
 * GitHub does not expose a single "default" method, so we mirror its own UI
 * preference order (merge commit → squash → rebase) among the allowed methods.
 * Defaults to a merge commit when capabilities cannot be read.
 */
function pickRepoDefaultMergeMethod(
  capabilities: RepoMergeMethodCapabilities,
): PrMergeMethod {
  if (capabilities.allowMergeCommit) return 'merge';
  if (capabilities.allowSquashMerge) return 'squash';
  if (capabilities.allowRebaseMerge) return 'rebase';
  return 'merge';
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function readRecordProperty(value: unknown, property: string): unknown {
  if (!isRecord(value)) {
    return undefined;
  }
  return value[property];
}

function collectErrorText(value: unknown): string[] {
  const parts: string[] = [];
  const message = readRecordProperty(value, 'message');
  if (typeof message === 'string') {
    parts.push(message);
  }

  const response = readRecordProperty(value, 'response');
  const data = readRecordProperty(response, 'data');
  const dataMessage = readRecordProperty(data, 'message');
  if (typeof dataMessage === 'string') {
    parts.push(dataMessage);
  }

  const errors = readRecordProperty(data, 'errors');
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      const entryMessage = readRecordProperty(entry, 'message');
      if (typeof entryMessage === 'string') {
        parts.push(entryMessage);
      }
    }
  }

  return parts;
}

function getErrorStatus(value: unknown): number | undefined {
  const status = readRecordProperty(value, 'status');
  if (typeof status === 'number') {
    return status;
  }

  const response = readRecordProperty(value, 'response');
  const responseStatus = readRecordProperty(response, 'status');
  return typeof responseStatus === 'number' ? responseStatus : undefined;
}

/** The writer's mergeability classes, also used by the desktop request handle. */
export function classifyPrMergeError(
  error: unknown,
): 'conflict' | 'retryable' | null {
  const status = getErrorStatus(error);
  const text = collectErrorText(error).join('\n').toLowerCase();
  if (/\bmerge conflicts?\b/.test(text)) {
    return 'conflict';
  }
  if (
    /\bnot mergeable\b/.test(text) ||
    /\bnot in a mergeable state\b/.test(text) ||
    /\bbase branch was modified\b/.test(text) ||
    /\breview and try the merge again\b/.test(text) ||
    /\btry the merge again\b/.test(text) ||
    /\bmerge commit cannot be cleanly created\b/.test(text)
  ) {
    return 'retryable';
  }

  return status === 405 || status === 409 ? 'retryable' : null;
}

function isRetryablePrMergeError(error: unknown): boolean {
  return classifyPrMergeError(error) === 'retryable';
}

function isDirtyMergeConflict(pr: {
  mergeable_state?: string | null;
}): boolean {
  return pr.mergeable_state?.toLowerCase() === 'dirty';
}

export interface MergePrForRepoResult {
  /** True only after this mutation merged the PR and a read confirmed it.
   * False when retry reconciliation discovers a merge with unknown origin. */
  newlyMerged?: boolean;
  /** `enqueued` when the base branch requires a merge queue. */
  outcome: MergePrRepoOutcome;
  /**
   * The repo's preferred method. Informational for `enqueued` results: the
   * merge queue's configuration decides how the PR lands, so do not display it.
   */
  mergeMethod: PrMergeMethod;
  /** Null for `enqueued` results. */
  mergeCommitSha: string | null;
  /** 1-based merge queue position for `enqueued` results, when known. */
  queuePosition?: number | null;
}

export async function readGitHubPullRequestMergePolicy(
  ref: GitHubPullRequestRef,
  client: GitHubClient,
): Promise<GitHubMergePolicy> {
  const settings = await client.enqueue(
    (octokit) => octokit.repos.get({ owner: ref.owner, repo: ref.repo }),
    'high',
    { operation: 'read', idempotency: 'safe' },
  );
  const capabilities = {
    allowMergeCommit: settings.data.allow_merge_commit ?? true,
    allowSquashMerge: settings.data.allow_squash_merge ?? true,
    allowRebaseMerge: settings.data.allow_rebase_merge ?? true,
  };
  const allowedStrategies: GitHubMergePolicy['preferredStrategy'][] = [];
  if (capabilities.allowMergeCommit) allowedStrategies.push('merge');
  if (capabilities.allowSquashMerge) allowedStrategies.push('squash');
  if (capabilities.allowRebaseMerge) allowedStrategies.push('rebase');
  const queue = await fetchMergeQueueState(client, ref, ref.number);
  return {
    allowedStrategies,
    preferredStrategy: pickRepoDefaultMergeMethod(capabilities),
    queueRequired: queue?.queueRequired === true,
  };
}

export async function mergePrForRemote(
  remote: { owner: string; repo: string },
  prNumber: number,
  expectedHeadSha: string,
  options: MergePrForRepoOptions,
  client: GitHubClient,
): Promise<MergePrForRepoResult> {
  const policy = options.allowEnqueue === false ? options.policy : undefined;
  const mergeMethod = policy
    ? (options.strategy ?? policy.preferredStrategy)
    : await (async (): Promise<PrMergeMethod> => {
        const repoSettings = await client.enqueue(
          (octokit) =>
            octokit.repos.get({ owner: remote.owner, repo: remote.repo }),
          'high',
          { operation: 'read', idempotency: 'safe' },
        );
        return (
          options.strategy ??
          pickRepoDefaultMergeMethod({
            allowMergeCommit: repoSettings.data.allow_merge_commit ?? true,
            allowSquashMerge: repoSettings.data.allow_squash_merge ?? true,
            allowRebaseMerge: repoSettings.data.allow_rebase_merge ?? true,
          })
        );
      })();

  const enqueuedResult = (
    queuePosition: number | null,
  ): MergePrForRepoResult => ({
    outcome: 'enqueued',
    mergeMethod,
    mergeCommitSha: null,
    queuePosition,
  });

  const enqueue = async (
    queueState: MergeQueueState,
  ): Promise<MergePrForRepoResult> => {
    if (queueState.isInMergeQueue) {
      return enqueuedResult(queueState.position);
    }
    try {
      const response = await client.enqueue(
        (octokit) =>
          octokit
            .graphql(ENQUEUE_PULL_REQUEST_MUTATION, {
              pullRequestId: queueState.pullRequestId,
              expectedHeadOid: expectedHeadSha,
            })
            .then(enqueueResponseOf),
        'high',
        { operation: 'mutation', idempotency: 'unsafe', resource: 'graphql' },
      );
      const position = response.enqueuePullRequest?.mergeQueueEntry?.position;
      return enqueuedResult(typeof position === 'number' ? position : null);
    } catch (error) {
      // "Already queued" (for example a second click before the status bar
      // refreshed) is success. Re-read instead of matching GitHub's message.
      const latest = await fetchMergeQueueState(client, remote, prNumber);
      if (latest?.isInMergeQueue) {
        return enqueuedResult(latest.position);
      }
      // The caller verified a head sha that is now stale; retrying cannot help.
      if (isHeadChangedEnqueueError(error)) {
        throw new Error(
          'Cannot add the pull request to the merge queue because the PR head commit changed. Refresh and try again.',
        );
      }
      throw error;
    }
  };

  const queueState = policy
    ? null
    : await fetchMergeQueueState(client, remote, prNumber);
  if (policy?.queueRequired || queueState?.queueRequired) {
    if (options.allowEnqueue === false)
      throw new GitHubRequestError(
        'merge_queue_required',
        'The base branch requires a merge queue.',
      );
    if (queueState) return enqueue(queueState);
  }

  // The queue state was unknown or stale (a ruleset enabled after the read) and
  // GitHub refused a direct merge because the base branch requires a merge
  // queue: re-read the state and enqueue instead. If that fails too,
  // surface GitHub's original merge error.
  const enqueueAfterQueueRejection = async (
    mergeError: unknown,
  ): Promise<MergePrForRepoResult> => {
    if (options.allowEnqueue === false)
      throw new GitHubRequestError(
        'merge_queue_required',
        'The base branch requires a merge queue.',
        { cause: mergeError },
      );
    const latest = await fetchMergeQueueState(client, remote, prNumber);
    if (!latest) {
      throw mergeError;
    }
    try {
      return await enqueue(latest);
    } catch {
      throw mergeError;
    }
  };

  const retryDelaysMs = options.retryDelaysMs ?? PR_MERGE_RETRY_DELAYS_MS;
  let attempt = 0;
  const verifyPrCanStillBeRetried = async (
    mergeError: unknown,
  ): Promise<MergePrForRepoResult | null> => {
    const latest = await client.enqueue(
      (octokit) =>
        octokit.pulls.get({
          owner: remote.owner,
          repo: remote.repo,
          pull_number: prNumber,
        }),
      'high',
      { operation: 'read', idempotency: 'safe' },
    );
    if (latest.data.merged) {
      return {
        outcome: 'merged',
        newlyMerged: false,
        mergeMethod,
        mergeCommitSha: latest.data.merge_commit_sha ?? null,
      };
    }
    if (latest.data.state !== 'open') {
      throw mergeError;
    }
    const latestHeadSha =
      typeof latest.data.head?.sha === 'string' ? latest.data.head.sha : null;
    if (latestHeadSha && latestHeadSha !== expectedHeadSha) {
      throw new Error(
        'Cannot retry the pull request merge because the PR head commit changed.',
      );
    }
    if (isDirtyMergeConflict(latest.data)) {
      throw mergeError;
    }

    return null;
  };

  while (true) {
    let mergeResult: PullMergeResponse;
    try {
      mergeResult = await client.enqueue(
        (octokit) =>
          octokit.pulls.merge({
            owner: remote.owner,
            repo: remote.repo,
            pull_number: prNumber,
            merge_method: mergeMethod,
            sha: expectedHeadSha,
          }),
        'high',
        { operation: 'mutation', idempotency: 'unsafe' },
      );
    } catch (error) {
      // Checked before the retryable branch, which treats 405/409 as transient
      // and would otherwise spend every retry delay on a permanent refusal.
      if (isMergeQueueRequiredError(error)) {
        return enqueueAfterQueueRejection(error);
      }
      if (!isRetryablePrMergeError(error) || attempt >= retryDelaysMs.length) {
        throw error;
      }

      const existingMerge = await verifyPrCanStillBeRetried(error);
      if (existingMerge) {
        return existingMerge;
      }

      const delayMs = retryDelaysMs[attempt];
      attempt += 1;
      // eslint-disable-next-line no-console
      console.warn(
        `[github-pr] GitHub reported PR #${prNumber} as temporarily not mergeable; retrying merge in ${delayMs}ms.`,
      );
      await delay(delayMs);
      continue;
    }

    if (!mergeResult.data.merged) {
      const error = new Error(
        mergeResult.data.message || 'GitHub did not merge the pull request.',
      );
      if (isMergeQueueRequiredError(error)) {
        return enqueueAfterQueueRejection(error);
      }
      if (!isRetryablePrMergeError(error) || attempt >= retryDelaysMs.length) {
        throw error;
      }
      const existingMerge = await verifyPrCanStillBeRetried(error);
      if (existingMerge) {
        return existingMerge;
      }
      const delayMs = retryDelaysMs[attempt];
      attempt += 1;
      // eslint-disable-next-line no-console
      console.warn(
        `[github-pr] GitHub did not merge PR #${prNumber} yet; retrying merge in ${delayMs}ms.`,
      );
      await delay(delayMs);
      continue;
    }

    // Verify GitHub now reports the PR as merged before we update Canopy tracking.
    const projection = await options.verify?.();
    const merged =
      projection ??
      (
        await client.enqueue(
          (octokit) =>
            octokit.pulls.get({
              owner: remote.owner,
              repo: remote.repo,
              pull_number: prNumber,
            }),
          'high',
          { operation: 'read', idempotency: 'safe' },
        )
      ).data.merged;
    if (!merged) {
      throw new Error(
        'Merge request succeeded but GitHub still reports the PR as open.',
      );
    }

    return {
      outcome: 'merged',
      newlyMerged: true,
      mergeMethod,
      mergeCommitSha: mergeResult.data.sha ?? null,
    };
  }
}
