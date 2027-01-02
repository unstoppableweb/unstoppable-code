import {
  GitHubRequestError,
  type GitHubPullRequestRecord,
} from '@canopy/core-runtime/node/github/request-handle';
import type { CorePullRequestHost } from '@canopy/core-runtime/node/github/core-pull-request';
import { sameGitHubRepository } from '@canopy/core-runtime/node/github/pull-request-ids';
import { getGitHubMergeQueue } from '../lib/github-merge-queue-read-model';
import {
  classifyPrMergeError,
  mergePrForRemote,
  readGitHubPullRequestMergePolicy,
} from '../lib/github-pr';
import {
  GitHubBrokerCredentialResetError,
  isGitHubBrokerError,
} from '@canopy/core-runtime/node/github/broker/errors';
import {
  closeGitHubPullRequest,
  createGitHubPullRequest,
  findOpenGitHubPullRequestForBranch,
  readGitHubBranchHead,
  updateGitHubPullRequest,
} from '../lib/github-pr-writes';
import {
  invalidateGitHubPullRequest,
  readGitHubPullRequestProjection,
  type GitHubPullRequestProjection,
} from '../lib/github-pr-read-model';
import {
  isDuplicatePrError,
  isPrBaseBranchCreationError,
} from '../lib/github-pr-rejections';
import {
  currentGitHubProjection,
  type PullRequestWriteCapture,
} from './projection-capture';

const GET_CALLER = 'core-pull-request-get';

function requestError(error: unknown): unknown {
  if (error instanceof GitHubRequestError) return error;
  if (error instanceof GitHubBrokerCredentialResetError)
    return new GitHubRequestError('not_authenticated', error.message, {
      cause: error,
    });
  if (!isGitHubBrokerError(error)) return error;
  const cause = { cause: error };
  switch (error.code) {
    case 'not_authenticated':
    case 'credential_reset':
      return new GitHubRequestError('not_authenticated', error.message, cause);
    case 'not_found':
    case 'permission_denied':
      return new GitHubRequestError('not_found', error.message, cause);
    case 'rate_limited':
      return new GitHubRequestError('rate_limited', error.message, {
        cause: error,
        ...(error.retryAt === undefined
          ? {}
          : { retryAfterMs: Math.max(0, error.retryAt - Date.now()) }),
      });
    case 'timeout':
      return new GitHubRequestError('timeout', error.message, cause);
    case 'cancelled':
      return new GitHubRequestError('cancelled', error.message, cause);
    case 'shutdown':
    case 'network':
    case 'server_error':
      return new GitHubRequestError('unavailable', error.message, cause);
    case 'invalid_response':
      return new GitHubRequestError('invalid_response', error.message, cause);
  }
}

async function mapped<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw requestError(error);
  }
}

function pullRequestRecord({
  view,
  detail,
}: GitHubPullRequestProjection): GitHubPullRequestRecord {
  return {
    number: view.ref.number,
    title: detail.title,
    body: detail.body,
    url: view.url,
    state: view.state,
    draft: view.isDraft,
    baseBranch: view.baseBranch,
    baseSha: detail.baseSha,
    headBranch: view.headBranch,
    headSha: view.headSha,
    mergeable: view.mergeable,
    reviewDecision: view.reviewDecision ?? 'none',
    checks: [...detail.checks],
    reviewThreadCount: detail.reviewThreadCount,
    unresolvedReviewThreadCount: detail.unresolvedReviewThreadCount,
    commentCount: detail.commentCount,
    updatedAt: detail.updatedAt,
  };
}

function writeRejection(error: unknown, duplicate: boolean): unknown {
  if (duplicate && isDuplicatePrError(error))
    return new GitHubRequestError(
      'duplicate',
      'GitHub reports an open pull request for the head branch.',
      { cause: error },
    );
  if (isPrBaseBranchCreationError(error))
    return new GitHubRequestError(
      'base_rejected',
      'GitHub refused the base branch.',
      { cause: error },
    );
  return requestError(error);
}

function writeCapture(): PullRequestWriteCapture | undefined {
  const capture = currentGitHubProjection();
  return capture?.kind === 'write' ? capture : undefined;
}

function servedByDaemon(): Promise<never> {
  return Promise.reject(
    new GitHubRequestError(
      'unavailable',
      'The background service serves this pull request operation.',
    ),
  );
}

const handle: CorePullRequestHost['github'] = {
  getMergeQueue: (params) => mapped(() => getGitHubMergeQueue(params)),
  getMergePolicy: (ref) =>
    mapped(async () => {
      const capture = currentGitHubProjection();
      if (
        capture?.kind === 'merge' &&
        capture.policy &&
        !capture.policyConsumed
      ) {
        capture.policyConsumed = true;
        if (
          capture.policyRead &&
          capture.current &&
          capture.policyRead.ref.number === ref.number &&
          sameGitHubRepository(capture.policyRead.ref, ref) &&
          capture.policyRead.record.headSha === capture.current.headSha &&
          capture.policyRead.record.baseBranch === capture.current.baseBranch
        )
          return capture.policy;
      }
      return readGitHubPullRequestMergePolicy(ref);
    }),
  mergePullRequest: (ref, input, policy) =>
    mapped(async () => {
      const capture = currentGitHubProjection();
      if (capture?.kind === 'merge') capture.mutationSent = true;
      let projection: GitHubPullRequestRecord | null | undefined;
      try {
        const result = await mergePrForRemote(
          ref,
          ref.number,
          input.expectedHeadSha,
          {
            strategy: input.strategy,
            allowEnqueue: false,
            policy,
            verify: async () => {
              invalidateGitHubPullRequest(ref);
              try {
                projection = pullRequestRecord(
                  await readGitHubPullRequestProjection(ref, {
                    refresh: true,
                    caller: GET_CALLER,
                  }),
                );
                return projection.state === 'merged' ? true : null;
              } catch {
                projection = null;
                return null;
              }
            },
          },
        );
        if (capture?.kind === 'merge') capture.result = result;
        return {
          ...result,
          ...(projection === undefined ? {} : { projection }),
        };
      } catch (error) {
        if (
          error instanceof Error &&
          error.message ===
            'Cannot retry the pull request merge because the PR head commit changed.'
        )
          throw new GitHubRequestError(
            'head_mismatch',
            'The pull request head changed.',
            { cause: error },
          );
        if (classifyPrMergeError(error) !== null)
          throw new GitHubRequestError(
            'not_mergeable',
            'GitHub refused the merge.',
            { cause: error },
          );
        throw error;
      } finally {
        invalidateGitHubPullRequest(ref);
      }
    }),
  getPullRequest: (ref, options) =>
    mapped(async (): Promise<GitHubPullRequestRecord> => {
      const record = pullRequestRecord(
        await readGitHubPullRequestProjection(ref, {
          refresh: options.refresh,
          caller: GET_CALLER,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
      const capture = currentGitHubProjection();
      if (capture?.kind === 'merge') {
        capture.current = record;
        if (capture.policy === undefined) {
          capture.policy = await readGitHubPullRequestMergePolicy(ref);
          capture.policyRead = { ref, record };
        }
      }
      return record;
    }),
  listPullRequests: servedByDaemon,
  getBranchHead: (repository, branch, options) =>
    mapped(async () => {
      const sha = await readGitHubBranchHead(
        repository,
        branch,
        options.signal,
      );
      return sha === null ? null : { sha };
    }),
  createPullRequest: async (repository, input) => {
    const capture = writeCapture();
    if (capture) capture.mutationSent = true;
    let created: { number: number; url: string };
    try {
      created = await createGitHubPullRequest(repository, {
        title: input.title,
        body: input.body,
        head: input.headBranch,
        base: input.baseBranch,
        draft: input.draft,
      });
    } catch (error) {
      throw writeRejection(error, true);
    }
    if (capture) capture.written = { ...created, created: true };
    return created;
  },
  findOpenPullRequest: (repository, headBranch, options) =>
    mapped(async () => {
      const found = await findOpenGitHubPullRequestForBranch(
        repository,
        headBranch,
        options.signal,
      );
      const capture = writeCapture();
      if (found && capture && capture.written === undefined)
        capture.written = { ...found, created: false };
      return found;
    }),
  updatePullRequest: async (ref, input) => {
    const capture = writeCapture();
    if (capture) capture.mutationSent = true;
    let updated: { number: number; url: string };
    try {
      updated = await updateGitHubPullRequest(ref, {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.baseBranch === undefined ? {} : { base: input.baseBranch }),
      });
    } catch (error) {
      throw writeRejection(error, false);
    }
    if (capture) capture.written = { ...updated, created: false };
    return updated;
  },
  closePullRequest: async (ref) => {
    const capture = writeCapture();
    if (capture) capture.mutationSent = true;
    let closed: { number: number; url: string };
    try {
      closed = await closeGitHubPullRequest(ref);
    } catch (error) {
      throw writeRejection(error, false);
    }
    if (capture) capture.written = { ...closed, created: false };
    return closed;
  },
  reopenPullRequest: servedByDaemon,
  replacePullRequestLabels: servedByDaemon,
  requestPullRequestReviewers: servedByDaemon,
};

export const desktopGitHubRequestHandle: CorePullRequestHost['github'] =
  Object.freeze(handle);
