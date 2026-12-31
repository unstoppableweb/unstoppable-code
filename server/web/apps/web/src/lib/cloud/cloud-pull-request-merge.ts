import { GitHubApiError } from '@/lib/github/app-client';
import {
  openGitHubUserClient,
  type GitHubUserClient,
} from '@/lib/github/user-client';
import {
  getCombinedStatus,
  getPullRequest,
  listCheckRuns,
  listReviews,
  type GitHubPull,
} from '@/lib/github/user-pull-requests';
import {
  branchRequiresMergeQueue,
  getPreferredMergeMethod,
  type GitHubMergeMethod,
  mergePullRequest,
} from '@/lib/github/user-pull-request-writes';
import {
  CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
  CloudPullRequestError,
  refuseCloudPastDeadline,
} from './cloud-pull-request-errors';
import { projectPullRequestStatus } from './cloud-pull-request-projection';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';
import {
  runCloudGitFetch,
  type CloudGitFetchInput,
  type CloudGitFetchResult,
} from './cloud-worktree-git-actions';
import {
  refreshCloudPullRequest,
  toCloudPullRequestGitHubError,
  type CloudPullRequestView,
} from './cloud-pull-requests';

export interface CloudPullRequestMergeExpectation {
  readonly expectedPrNumber: number;
  readonly expectedBaseBranch: string;
  readonly expectedHeadBranch: string;
  readonly expectedHeadSha: string;
  readonly deadlineAt?: number;
  readonly method?: GitHubMergeMethod;
}

export interface CloudPullRequestMergeDeps {
  readonly openGitHub: (userId: number) => Promise<GitHubUserClient>;
  readonly refresh: (
    target: CloudPullRequestTarget,
  ) => Promise<CloudPullRequestView>;
  readonly fetchBase: (
    target: CloudPullRequestTarget,
    input: CloudGitFetchInput,
  ) => Promise<CloudGitFetchResult>;
  readonly readBase: (
    target: CloudPullRequestTarget,
    baseBranch: string,
  ) => Promise<void>;
  readonly updateWorktreeBase: (
    target: CloudPullRequestTarget,
    baseBranch: string,
  ) => Promise<void>;
}

function refOf(target: CloudPullRequestTarget): {
  owner: string;
  repo: string;
} {
  return { owner: target.repository.owner, repo: target.repository.name };
}

async function openPull(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  number: number,
): Promise<GitHubPull> {
  const pull = await getPullRequest(client, { ...refOf(target), number });
  if (
    pull.number !== number ||
    pull.state !== 'open' ||
    pull.merged ||
    pull.headRepositoryId !== target.repository.githubRepositoryId
  ) {
    throw new CloudPullRequestError('stale-state');
  }
  return pull;
}

async function alreadyMerged(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  expected: CloudPullRequestMergeExpectation,
): Promise<boolean> {
  const pull = await getPullRequest(client, {
    ...refOf(target),
    number: expected.expectedPrNumber,
  });
  return (
    pull.merged &&
    pull.number === expected.expectedPrNumber &&
    pull.headRepositoryId === target.repository.githubRepositoryId &&
    pull.headSha === expected.expectedHeadSha
  );
}

async function mergeReady(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  pull: GitHubPull,
): Promise<boolean> {
  const ref = refOf(target);
  const [reviews, checkRuns, combinedStatus] = await Promise.all([
    listReviews(client, { ...ref, number: pull.number }),
    listCheckRuns(client, { ...ref, sha: pull.headSha }),
    getCombinedStatus(client, { ...ref, sha: pull.headSha }),
  ]);
  return (
    projectPullRequestStatus({
      pull,
      checkRuns: checkRuns.items,
      checkRunsComplete: checkRuns.complete,
      combinedStatus,
      reviews: reviews.items,
      reviewsComplete: reviews.complete,
      worktreeLocalId: target.worktreeExternalId,
      repository: {
        repoId: target.repository.externalId,
        name: target.repository.name,
      },
    })?.mergeReady === true
  );
}

async function refusedMerge(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  pull: GitHubPull,
  error: GitHubApiError,
): Promise<'merged' | CloudPullRequestError> {
  if (error.status === 409) return new CloudPullRequestError('stale-state');
  if (error.status === 405) {
    const queued = await branchRequiresMergeQueue(client, {
      ...refOf(target),
      branch: pull.baseRef,
    }).catch((): boolean => false);
    return new CloudPullRequestError(
      queued ? 'merge-queue-required' : 'merge-not-ready',
    );
  }
  if (error.kind === 'network' || error.kind === 'server-error') {
    const after = await getPullRequest(client, {
      ...refOf(target),
      number: pull.number,
    }).catch((): null => null);
    if (after?.merged === true) return 'merged';
  }
  return toCloudPullRequestGitHubError(error);
}

export async function mergeCloudPullRequest(
  target: CloudPullRequestTarget,
  expected: CloudPullRequestMergeExpectation,
  deps: CloudPullRequestMergeDeps = defaultCloudPullRequestMergeDeps(),
): Promise<CloudPullRequestView | null> {
  try {
    const client = await deps.openGitHub(target.userId);
    if (await alreadyMerged(target, client, expected)) {
      return await deps.refresh(target).catch((): null => null);
    }
    const pull = await openPull(target, client, expected.expectedPrNumber);
    if (
      pull.baseRef !== expected.expectedBaseBranch ||
      pull.headRef !== expected.expectedHeadBranch ||
      pull.headSha !== expected.expectedHeadSha
    ) {
      throw new CloudPullRequestError('stale-state');
    }
    if (!(await mergeReady(target, client, pull))) {
      throw new CloudPullRequestError('merge-not-ready');
    }
    const method = await getPreferredMergeMethod(client, refOf(target));
    if (expected.method !== undefined && expected.method !== method)
      throw new CloudPullRequestError('stale-state', {
        cause: CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
      });
    refuseCloudPastDeadline(expected.deadlineAt, Date.now());
    try {
      await mergePullRequest(client, {
        ...refOf(target),
        number: pull.number,
        sha: pull.headSha,
        method,
      });
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      const outcome = await refusedMerge(target, client, pull, error);
      if (outcome !== 'merged') throw outcome;
    }
  } catch (error) {
    throw toCloudPullRequestGitHubError(error);
  }
  return deps.refresh(target).catch((): null => null);
}

export interface CloudBaseAlignmentInput extends CloudGitFetchInput {
  readonly expectedPrNumber: number;
  readonly baseBranch: string;
}

export type CloudBaseAlignmentOutcome =
  | {
      readonly pending: true;
      readonly operationId: string;
      readonly step?: never;
      readonly headSha?: never;
      readonly view: null;
    }
  | { readonly pending: false; readonly view: CloudPullRequestView | null };

export async function alignCloudWorktreeBase(
  target: CloudPullRequestTarget,
  input: CloudBaseAlignmentInput,
  deps: CloudPullRequestMergeDeps = defaultCloudPullRequestMergeDeps(),
): Promise<CloudBaseAlignmentOutcome> {
  await verifyAlignedPull(target, input, deps);
  const fetched = await deps.fetchBase(target, {
    idempotencyKey: input.idempotencyKey,
    ...(input.operationId === undefined
      ? {}
      : { operationId: input.operationId }),
  });
  if (fetched.status === 'pending') {
    return { pending: true, operationId: fetched.operationId, view: null };
  }
  return {
    pending: false,
    view: await adoptCloudWorktreeBase(target, input, deps),
  };
}

async function verifyAlignedPull(
  target: CloudPullRequestTarget,
  input: CloudBaseAdoption,
  deps: CloudPullRequestMergeDeps,
): Promise<void> {
  try {
    const client = await deps.openGitHub(target.userId);
    const pull = await openPull(target, client, input.expectedPrNumber);
    if (pull.baseRef !== input.baseBranch) {
      throw new CloudPullRequestError('stale-state');
    }
  } catch (error) {
    throw toCloudPullRequestGitHubError(error);
  }
}

export type CloudBaseAdoption = Pick<
  CloudBaseAlignmentInput,
  'expectedPrNumber' | 'baseBranch'
> & {
  readonly deadlineAt?: number;
};

export async function adoptCloudWorktreeBase(
  target: CloudPullRequestTarget,
  input: CloudBaseAdoption,
  deps: CloudPullRequestMergeDeps = defaultCloudPullRequestMergeDeps(),
): Promise<CloudPullRequestView | null> {
  await verifyAlignedPull(target, input, deps);
  await deps.readBase(target, input.baseBranch);
  refuseCloudPastDeadline(input.deadlineAt, Date.now());
  await deps.updateWorktreeBase(target, input.baseBranch);
  return deps
    .refresh({
      ...target,
      repository: { ...target.repository, baseBranch: input.baseBranch },
    })
    .catch((): null => null);
}

export function defaultCloudPullRequestMergeDeps(): CloudPullRequestMergeDeps {
  return {
    openGitHub: async (userId) => (await openGitHubUserClient(userId)).client,
    refresh: (target) => refreshCloudPullRequest(target),
    fetchBase: (target, input) => runCloudGitFetch(target, input),
    readBase: async (target, baseBranch) => {
      const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
      try {
        await getCoreFacade().getSessionGitChangeSet(
          target.coreAccountId,
          target.coreSessionId,
          {
            key: 'cloud',
            wake: false,
            repoId: target.repository.coreRepoId,
            scope: 'committed',
            base: baseBranch,
          },
        );
      } catch (error) {
        throw new CloudPullRequestError('repository-not-ready', {
          cause: error,
        });
      }
    },
    updateWorktreeBase: async (target, baseBranch) => {
      const { updateCloudWorktreeBaseBranch } =
        await import('./cloud-pull-request-worktree-base');
      await updateCloudWorktreeBaseBranch(target, baseBranch);
    },
  };
}
