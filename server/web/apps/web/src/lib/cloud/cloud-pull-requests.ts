import { BRANCH_PR_LIMIT } from '@canopy/protocol/pull-requests';
// ---------------------------------------------------------------------------
// Pull requests for cloud repository worktrees (REG-3025). Server-only.
//
// Every GitHub call runs with the worktree owner's user token (option C):
// GitHub attributes the work to the user and refuses what the user may not
// do. Core supplies only the sandbox's git sample (`git/status`, never
// waking it); GitHub supplies the pull request.
//
// Refresh: the PR is found by the sampled branch (falling back to the
// recorded branch while the sandbox sleeps), same-repository heads only, an
// open PR before a newer closed one. Checks are read for the PR's head SHA
// and projected by `cloud-pull-request-projection.ts`. The result is
// recorded as the repository's `lastPullRequest` (REG-3022 reserved it), which
// also stops automatic branch renaming (`pr-exists`).
//
// The returned status carries `worktreeLocalId = worktreeExternalId`; the
// browser keys it by its own local id.
//
// A multi-repository worktree (REG-3023) refreshes every repository and
// merges them into one view: `repos` in project order, the root's flat fields
// and git sample. A mutation acts on one repository and names it in its
// `mutationResult`; the view that follows it is the merged one.
// ---------------------------------------------------------------------------

import type {
  RemoteControlPrStatus,
  RemoteControlPullRequestRepo,
} from '@canopy/protocol/remote-control/shell';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import {
  GitHubApiError,
  GitHubRateLimitedError,
  GitHubValidationError,
} from '@/lib/github/app-client';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import {
  openGitHubUserClient,
  type GitHubUserClient,
} from '@/lib/github/user-client';
import {
  createPullRequest,
  getBranchCommitsAhead,
  getBranchHead,
  getCombinedStatus,
  getRepositoryAccess,
  getPullRequest,
  listCheckRuns,
  listPullRequestsForHead,
  countUnresolvedReviewThreads,
  listReviews,
  type GitHubPull,
} from '@/lib/github/user-pull-requests';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import {
  CLOUD_PULL_REQUEST_HEAD_MISSING,
  CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
  CloudPullRequestError,
} from './cloud-pull-request-errors';
import {
  generatePullRequestContent,
  type PullRequestContentInput,
} from './cloud-pull-request-content';
import {
  atMergedHead,
  projectPullRequestActions,
  projectUnavailablePullRequestActions,
  type CloudPullRequestActionRepo,
  type CloudPullRequestActionState,
} from './cloud-pull-request-actions';
import {
  cloudPullRequestRepoId,
  cloudPullRequestRepoName,
  projectPullRequestStatus,
  pullRequestCheckRuns,
  type PullRequestCheckIdentity,
} from './cloud-pull-request-projection';
import {
  resolveCloudPullRequestSweepTarget,
  type CloudPullRequestTarget,
} from './cloud-pull-request-target';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type {
  CloudPullRequestHookObserver,
  CloudPullRequestObservation,
} from '@/lib/web-core/cloud-pull-request-hooks';

const log = loggerFor('cloud-pull-requests');

/** `CloudWorktreeRepository.lastPullRequest`, version 1. */
export interface LastPullRequestV1 {
  readonly v: 1;
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'closed' | 'merged' | 'draft';
  readonly headSha: string;
  readonly baseBranch: string;
  readonly openedAt: string;
  readonly mergedAt: string | null;
  readonly observedAt: string;
  readonly title: string;
  readonly checkStatus: NonNullable<RemoteControlPrStatus['checkStatus']>;
  /** The status row's `repos[].repoId`/`repoName`, so a load can seed it. */
  readonly repoId: string;
  readonly repoName: string;
}

/** The sandbox's git sample for the repository; null fields as Core says. */
export interface CloudPullRequestGitState {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstream: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly dirty: boolean;
  /**
   * The branch has commits its base does not (merge base ≠ head): what the
   * desktop header calls commits ahead, which Create PR needs. `null` when
   * the committed range could not be read.
   */
  readonly commitsAheadOfBase: boolean | null;
}

export interface CloudPullRequestView {
  readonly status: RemoteControlPrStatus | null;
  /** Null when the sandbox could not be sampled without waking it. */
  readonly git: CloudPullRequestGitState | null;
  /** What the action row may offer, decided here (REG-3025). */
  readonly actions: CloudPullRequestActionState;
  readonly refreshedAt: string;
}

export interface CloudPullRequestStore {
  recordLastPullRequest(
    repositoryExternalId: string,
    record: LastPullRequestV1 | null,
  ): Promise<void>;
}

export interface CloudPullRequestDeps {
  /** `signal` aborts every GitHub request of the client (REG-3026). */
  readonly openGitHub: (
    userId: number,
    signal?: AbortSignal,
  ) => Promise<GitHubUserClient>;
  readonly core: Pick<
    CoreFacade,
    'getSessionGitStatus' | 'getSessionGitChangeSet' | 'getSessionGitDiff'
  >;
  readonly store: CloudPullRequestStore;
  readonly generateContent: (
    input: PullRequestContentInput,
  ) => Promise<{ title: string; body: string }>;
  readonly now: () => number;
  /** Aborts the Core and GitHub reads at the sweep's deadline (REG-3026). */
  readonly signal?: AbortSignal;
  /** The sweep shows no git state, so it skips CAN-6508's GitHub compare. */
  readonly skipRemoteCompare?: true;
  /**
   * The sweep's pull request hooks (CAN-6882): told what each repository's
   * look saw, once it was recorded. A person's refresh fires none.
   */
  readonly observe?: CloudPullRequestHookObserver;
}

/** What the user saw when they chose Create PR. */
export interface CloudPullRequestCreateExpectation {
  readonly expectedBaseBranch: string;
  readonly expectedHeadBranch: string;
  readonly expectedHeadSha: string;
  /** What the caller wrote (`core.pullRequest.create`); absent, it is generated. */
  readonly content?: { readonly title: string; readonly body: string };
  /** Epoch ms; past it, the create refuses (`cancelled`) instead of posting. */
  readonly deadlineAt?: number;
}

/** Maps a GitHub or connection failure to the route's typed error. */
export function toCloudPullRequestGitHubError(
  error: unknown,
): CloudPullRequestError {
  if (error instanceof CloudPullRequestError) return error;
  if (isGitHubCloudConnectionError(error)) {
    switch (error.code) {
      case 'github-cloud-disconnected':
        return new CloudPullRequestError('github-disconnected', {
          cause: error,
        });
      case 'github-cloud-needs-reauth':
        return new CloudPullRequestError('github-needs-reauth', {
          cause: error,
        });
      case 'github-cloud-needs-install':
      case 'github-cloud-installation-not-visible':
        return new CloudPullRequestError('github-forbidden', { cause: error });
      case 'github-rate-limited':
        return new CloudPullRequestError('github-rate-limited', {
          cause: error,
        });
      default:
        return new CloudPullRequestError('github-unavailable', {
          cause: error,
        });
    }
  }
  if (error instanceof GitHubRateLimitedError) {
    return new CloudPullRequestError('github-rate-limited', {
      retryAt: error.retryAt,
      cause: error,
    });
  }
  if (error instanceof GitHubApiError) {
    switch (error.kind) {
      case 'rate-limited':
        return new CloudPullRequestError('github-rate-limited', {
          cause: error,
        });
      case 'unauthorized':
        return new CloudPullRequestError('github-needs-reauth', {
          cause: error,
        });
      case 'forbidden':
      case 'not-found':
        return new CloudPullRequestError('github-forbidden', { cause: error });
      default:
        return new CloudPullRequestError('github-unavailable', {
          cause: error,
        });
    }
  }
  return new CloudPullRequestError('github-unavailable', { cause: error });
}

/**
 * The repository's git sample, without waking the sandbox. Any failure
 * (asleep, busy, unsupported, transport) is `null`: the PR card still shows.
 */
/** The sweep's abort signal for a Core read; a request's reads carry none. */
function coreOptions(
  deps: CloudPullRequestDeps,
): [] | [{ readonly signal: AbortSignal }] {
  return deps.signal === undefined ? [] : [{ signal: deps.signal }];
}

/** Whether HEAD has commits the tracked base does not; null when unknown. */
async function readCommitsAheadOfBase(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps,
): Promise<boolean | null> {
  try {
    const committed = await deps.core.getSessionGitChangeSet(
      target.coreAccountId,
      target.coreSessionId,
      {
        key: 'cloud',
        wake: false,
        repoId: target.repository.coreRepoId,
        scope: 'committed',
        base: target.repository.baseBranch,
      },
      ...coreOptions(deps),
    );
    return committed.mergeBaseSha === null
      ? null
      : committed.mergeBaseSha !== committed.headSha;
  } catch {
    return null;
  }
}

async function readGitState(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps,
): Promise<CloudPullRequestGitState | null> {
  try {
    const status = await deps.core.getSessionGitStatus(
      target.coreAccountId,
      target.coreSessionId,
      { key: 'cloud', wake: false, repoId: target.repository.coreRepoId },
      ...coreOptions(deps),
    );
    const entry = status.repositories.find(
      (repository) => repository.repoId === target.repository.coreRepoId,
    );
    if (entry === undefined || entry.state !== 'OK') return null;
    return {
      branch: entry.branch,
      headSha: entry.headSha,
      upstream: entry.upstream,
      ahead: entry.ahead,
      behind: entry.behind,
      dirty: entry.dirty,
      commitsAheadOfBase: await readCommitsAheadOfBase(target, deps),
    };
  } catch (error) {
    if (!(error instanceof CoreApiError)) {
      log.warn('cloud pull request git sample failed', {
        worktreeExternalId: target.worktreeExternalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  }
}

/**
 * The branch the worktree's pull requests are found by: the sampled one
 * (never waking the sandbox), else the recorded one.
 */
export async function readCloudPullRequestBranch(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<string> {
  try {
    const status = await deps.core.getSessionGitStatus(
      target.coreAccountId,
      target.coreSessionId,
      { key: 'cloud', wake: false, repoId: target.repository.coreRepoId },
      ...coreOptions(deps),
    );
    const entry = status.repositories.find(
      (repository) => repository.repoId === target.repository.coreRepoId,
    );
    if (entry?.state === 'OK' && entry.branch !== null) return entry.branch;
  } catch (error) {
    // Asleep, busy or unreachable: the recorded branch.
    if (!(error instanceof CoreApiError)) {
      log.warn('cloud pull request branch sample failed', {
        worktreeExternalId: target.worktreeExternalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return target.repository.branchName;
}

/** The newest open same-repository PR, else the newest same-repository one. */
function selectPull(
  pulls: readonly GitHubPull[],
  target: CloudPullRequestTarget,
): GitHubPull | null {
  const own = pulls.filter(
    (pull) => pull.headRepositoryId === target.repository.githubRepositoryId,
  );
  return own.find((pull) => pull.state === 'open') ?? own[0] ?? null;
}

/**
 * The worktree's PR for `branch`: the open one when there is one, however
 * many closed PRs came after it, or else the newest closed or merged one.
 */
async function findPullForHead(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  branch: string,
): Promise<{ primary: GitHubPull; related: GitHubPull[] } | null> {
  const ref = {
    owner: target.repository.owner,
    repo: target.repository.name,
    branch,
  };
  const recent = await listPullRequestsForHead(client, {
    ...ref,
    state: 'all',
  });
  let primary = selectPull(recent, target);
  if (primary?.state !== 'open' && recent.length >= 10) {
    primary =
      selectPull(
        await listPullRequestsForHead(client, { ...ref, state: 'open' }),
        target,
      ) ?? primary;
  }
  if (!primary) return null;
  const number = primary.number;
  const related = recent
    .filter(
      (item) =>
        item.number !== number &&
        item.headRepositoryId === target.repository.githubRepositoryId,
    )
    .slice(0, BRANCH_PR_LIMIT - 1);
  return { primary, related };
}

function lastPullRequestOf(
  status: RemoteControlPrStatus,
  pull: GitHubPull,
  observedAt: string,
  repository: CloudPullRequestTarget['repository'],
): LastPullRequestV1 {
  const state =
    status.state === 'merged' ||
    status.state === 'closed' ||
    status.state === 'draft'
      ? status.state
      : 'open';
  return {
    v: 1,
    number: pull.number,
    url: pull.url,
    state,
    headSha: pull.headSha,
    baseBranch: pull.baseRef,
    openedAt: pull.createdAt,
    mergedAt: pull.mergedAt,
    observedAt,
    title: pull.title,
    checkStatus: status.checkStatus ?? 'none',
    repoId: cloudPullRequestRepoId(repository),
    repoName: cloudPullRequestRepoName(repository),
  };
}

/**
 * Unresolved review threads, or null when unknown: Merge then carries the
 * warning the desktop header shows for an unknown thread state.
 */
async function unresolvedThreads(
  client: GitHubUserClient,
  ref: { owner: string; repo: string; number: number },
): Promise<number | null> {
  try {
    return await countUnresolvedReviewThreads(client, ref);
  } catch (error) {
    // A rate limit or lost connection fails the whole refresh as it would
    // for any other read; anything else (GraphQL refusing the query, say)
    // only leaves the thread state unknown.
    if (
      error instanceof GitHubRateLimitedError ||
      isGitHubCloudConnectionError(error)
    ) {
      throw error;
    }
    return null;
  }
}

/** Reads the PR and its checks; no Core mutation, no sandbox wake. */
async function readPullRequest(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  branch: string,
): Promise<{
  pull: GitHubPull;
  status: RemoteControlPrStatus;
  /** Each check detail's identity (CAN-6882), in their order. */
  checkRuns: PullRequestCheckIdentity[];
  /** Every check run and status of the head was read (CAN-6882). */
  checksComplete: boolean;
} | null> {
  const ref = { owner: target.repository.owner, repo: target.repository.name };
  const found = await findPullForHead(target, client, branch);
  if (found === null) return null;
  const { primary: listed, related } = found;
  const open = listed.state === 'open';
  // Lists omit the diff. Optional reads must not turn a missing count into
  // a failed primary refresh or change the PR targeted by a write.
  const withCounts = async (item: GitHubPull): Promise<GitHubPull> => {
    const details = await getPullRequest(client, {
      ...ref,
      number: item.number,
    }).catch(() => null);
    return details?.number === item.number
      ? { ...item, additions: details.additions, deletions: details.deletions }
      : item;
  };
  const [pull, reviews, relatedPulls] = await Promise.all([
    open
      ? getPullRequest(client, { ...ref, number: listed.number })
      : withCounts(listed),
    listReviews(client, { ...ref, number: listed.number }),
    Promise.all(related.map(withCounts)),
  ]);
  const [checkRuns, combinedStatus, unresolvedReviewThreadCount] = open
    ? await Promise.all([
        listCheckRuns(client, { ...ref, sha: pull.headSha }),
        getCombinedStatus(client, { ...ref, sha: pull.headSha }),
        unresolvedThreads(client, { ...ref, number: pull.number }),
      ])
    : [{ items: [], complete: true }, null, null];
  const status = projectPullRequestStatus({
    pull,
    relatedPulls,
    checkRuns: checkRuns.items,
    checkRunsComplete: checkRuns.complete,
    combinedStatus,
    reviews: reviews.items,
    reviewsComplete: reviews.complete,
    ...(unresolvedReviewThreadCount === null
      ? {}
      : { unresolvedReviewThreadCount }),
    worktreeLocalId: target.worktreeExternalId,
    repository: {
      repoId: cloudPullRequestRepoId(target.repository),
      name: cloudPullRequestRepoName(target.repository),
    },
  });
  return status === null
    ? null
    : {
        pull,
        status,
        checkRuns: pullRequestCheckRuns(
          { checkRuns: checkRuns.items, combinedStatus },
          pull.headSha,
        ),
        checksComplete:
          // As the projection reads it: only the head's own status counts.
          checkRuns.complete &&
          (combinedStatus?.sha !== pull.headSha || combinedStatus.complete),
      };
}

/**
 * GitHub's head of the checkout's branch when the sandbox may be behind it
 * unseen (CAN-6508): it never fetches, so its sample reads 0 behind after
 * the branch gains commits. Only a published branch with nothing of its own
 * on top is compared; a diverged one keeps its sample. The open pull
 * request's head is the branch's, so at the checkout's head nothing is read;
 * while they differ one compare decides, since GitHub moves the pull request
 * a moment after a push lands. 0 when GitHub's branch is not strictly ahead.
 */
export async function readRemoteBehind(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  git: Pick<
    CloudPullRequestGitState,
    'branch' | 'headSha' | 'upstream' | 'ahead' | 'behind'
  > | null,
  pull: Pick<GitHubPull, 'state' | 'headSha'> | null,
): Promise<number> {
  if (
    git === null ||
    git.branch === null ||
    git.headSha === null ||
    git.upstream === null ||
    git.ahead !== 0 ||
    git.behind !== 0
  ) {
    return 0;
  }
  if (pull?.state === 'open' && pull.headSha === git.headSha) return 0;
  return getBranchCommitsAhead(client, {
    owner: target.repository.owner,
    repo: target.repository.name,
    branch: git.branch,
    sha: git.headSha,
  });
}

/** What the hooks read of a look at the repository's pull request (CAN-6882). */
function hookObservationOf(
  target: CloudPullRequestTarget,
  found: {
    pull: GitHubPull;
    status: RemoteControlPrStatus;
    checkRuns: readonly PullRequestCheckIdentity[];
    checksComplete: boolean;
  } | null,
): CloudPullRequestObservation | null {
  if (found === null) return null;
  const { pull, status, checkRuns, checksComplete } = found;
  const mergeable = pull.mergeableState;
  return {
    repository: `${target.repository.owner}/${target.repository.name}`,
    number: pull.number,
    url: pull.url,
    state: pull.merged
      ? 'merged'
      : pull.state === 'closed'
        ? 'closed'
        : pull.draft
          ? 'draft'
          : 'open',
    headSha: pull.headSha,
    openedAt: pull.createdAt,
    headBranch: pull.headRef,
    baseBranch: pull.baseRef,
    // The details past the read runs stand for unread checks: not a check.
    checks: (status.checkDetails ?? [])
      .slice(0, checkRuns.length)
      .map((detail, index) => ({
        key: checkRuns[index]?.key ?? `name:${detail.name}`,
        name: detail.name,
        // Action required and stale read as neutral, but don't pass.
        status:
          detail.status === 'neutral' &&
          detail.executionState !== 'neutral' &&
          detail.executionState !== 'skipped'
            ? 'attention'
            : detail.status,
        run: checkRuns[index]?.run ?? null,
      })),
    checksComplete,
    // GitHub reports `unknown` while it computes mergeability.
    hasConflicts:
      mergeable === undefined || mergeable === 'unknown'
        ? null
        : mergeable === 'dirty',
  };
}

/**
 * One repository's pull request and git sample. Throws
 * `CloudPullRequestError` for GitHub and connection failures; never for a
 * sleeping sandbox.
 */
export async function refreshCloudPullRequestRepository(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  const refreshedAt = new Date(deps.now()).toISOString();
  // Read before GitHub is sampled (CAN-6882): the look keeps its hook state
  // only over this one, so an earlier sample never replaces a later one's.
  const hooks =
    deps.observe === undefined
      ? null
      : await deps.observe.checkpoint(target.repository.externalId);
  const git = await readGitState(target, deps);
  const branch = git?.branch ?? target.repository.branchName;
  deps.signal?.throwIfAborted();
  let found: Awaited<ReturnType<typeof readPullRequest>>;
  let remoteBehind: number;
  try {
    const client = await deps.openGitHub(target.userId, deps.signal);
    found = await readPullRequest(target, client, branch);
    remoteBehind =
      deps.skipRemoteCompare === true
        ? 0
        : await readRemoteBehind(target, client, git, found?.pull ?? null);
  } catch (error) {
    throw toCloudPullRequestGitHubError(error);
  }
  // A read past the deadline may have settled as unknown: record nothing.
  deps.signal?.throwIfAborted();
  // The sweep's hooks see the look (CAN-6882); a person's refresh fires
  // none, and the sweep keeps a pull request its hooks still see open.
  if (deps.observe !== undefined && hooks !== null)
    await deps.observe.observe({
      worktreeExternalId: target.worktreeExternalId,
      checkpoint: hooks,
      observed: hookObservationOf(target, found),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
  // Past the deadline the record waits for the next look, as its hooks do.
  deps.signal?.throwIfAborted();
  await deps.store.recordLastPullRequest(
    target.repository.externalId,
    found === null
      ? null
      : lastPullRequestOf(
          found.status,
          found.pull,
          refreshedAt,
          target.repository,
        ),
  );
  const status = found?.status ?? null;
  const prHeadSha = found?.pull.headSha ?? null;
  // At its merged pull request's head the branch has nothing new, though
  // the sandbox's stale base still reads it as ahead (CAN-6505).
  const merged = atMergedHead(
    git,
    status,
    found?.pull ?? null,
    target.repository.baseBranch,
  );
  const shown =
    git === null
      ? null
      : {
          ...git,
          ...(merged ? { commitsAheadOfBase: false } : {}),
          // GitHub's count: the sandbox never fetches, so its own reads 0.
          ...(remoteBehind > 0 ? { behind: remoteBehind } : {}),
        };
  return {
    status,
    git: shown,
    actions: projectPullRequestActions({
      git: shown,
      status,
      prHeadSha,
      atMergedHead: merged,
      repository: target.repository,
    }),
    refreshedAt,
  };
}

/** Repositories a multi-repository refresh reads at once, as desktop does. */
const REFRESH_CONCURRENCY = 4;

type RepositoryRefresh =
  | { readonly ok: true; readonly view: CloudPullRequestView }
  | { readonly ok: false; readonly error: CloudPullRequestError };

/**
 * The worktree's pull requests and git sample: its one repository's, or, for
 * a multi-repository worktree, every repository's merged into one view. A
 * repository whose refresh is refused shows as unavailable; the refresh
 * throws only when every repository's is (a rate limit, say).
 */
export async function refreshCloudPullRequest(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  if (target.repositories === undefined) {
    return refreshCloudPullRequestRepository(target, deps);
  }
  // The target's own entry carries what the caller just changed (an aligned
  // base).
  const repositories = target.repositories.map((repository) =>
    repository.externalId === target.repository.externalId
      ? target.repository
      : repository,
  );
  const refreshedAt = new Date(deps.now()).toISOString();
  const refreshes: RepositoryRefresh[] = [];
  for (let at = 0; at < repositories.length; at += REFRESH_CONCURRENCY) {
    deps.signal?.throwIfAborted();
    const batch = repositories.slice(at, at + REFRESH_CONCURRENCY);
    refreshes.push(
      ...(await Promise.all(
        batch.map((repository) =>
          refreshCloudPullRequestRepository(
            { ...target, repository },
            deps,
          ).then(
            (view): RepositoryRefresh => ({ ok: true, view }),
            (error: unknown): RepositoryRefresh => {
              if (error instanceof CloudPullRequestError) {
                return { ok: false, error };
              }
              throw error;
            },
          ),
        ),
      )),
    );
  }
  const refused = refreshes.find((refresh) => !refresh.ok);
  if (refused !== undefined && refreshes.every((refresh) => !refresh.ok)) {
    throw refused.error;
  }
  const statusRepos: RemoteControlPullRequestRepo[] = [];
  const actionRepos: CloudPullRequestActionRepo[] = [];
  repositories.forEach((repository, index) => {
    const refresh = refreshes[index];
    if (refresh?.ok === true) {
      statusRepos.push(
        ...(refresh.view.status?.repos ?? [
          {
            repoId: cloudPullRequestRepoId(repository),
            repoName: cloudPullRequestRepoName(repository),
            prLookupAvailable: true,
            status: null,
          },
        ]),
      );
      actionRepos.push(...refresh.view.actions.repos);
    } else {
      statusRepos.push({
        repoId: cloudPullRequestRepoId(repository),
        repoName: cloudPullRequestRepoName(repository),
        prLookupAvailable: false,
        status: null,
      });
      actionRepos.push(projectUnavailablePullRequestActions(repository));
    }
  });
  const [root] = refreshes;
  const rootView = root?.ok === true ? root.view : null;
  return {
    status: {
      ...(rootView?.status ?? { worktreeLocalId: target.worktreeExternalId }),
      repos: statusRepos,
    },
    git: rootView?.git ?? null,
    actions: { busy: false, repos: actionRepos },
    refreshedAt,
  };
}

/** What the sweep's refresh of one worktree came to (REG-3026). */
export interface CloudPullRequestSweepOutcome {
  readonly kind: 'refreshed' | 'skipped';
  readonly code?: string;
}

/**
 * The usage-sync sweep's refresh of worktree `worktreeId` (REG-3026), so its
 * recorded PR stays fresh with no browser open: only while this deployment
 * offers Cloud Git, never waking, its Core and GitHub reads aborted at
 * `deadlineMs`, nothing started or recorded after it (`deadline`). A typed
 * refusal (not ready, rate limit, reauth) is a skip; anything else throws.
 */
export async function refreshCloudPullRequestForSweep(
  worktreeId: number,
  options: { readonly deadlineMs: number },
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestSweepOutcome> {
  const target = await resolveCloudPullRequestSweepTarget(worktreeId);
  if (target === null) {
    return { kind: 'skipped', code: 'repository-not-ready' };
  }
  if (!isCloudGitEnabled()) {
    return { kind: 'skipped', code: 'cloud-git-disabled' };
  }
  // Whole milliseconds: the timer refuses a fractional delay.
  const left = Math.max(1, Math.floor(options.deadlineMs - deps.now()));
  const signal = AbortSignal.timeout(left);
  try {
    // Loaded lazily: the hooks bring in the web core's run service.
    const observe =
      deps.observe ??
      (
        await import('@/lib/web-core/cloud-hook-service')
      ).webCoreCloudPullRequestHooks();
    await refreshCloudPullRequest(target, {
      ...deps,
      signal,
      skipRemoteCompare: true,
      observe,
    });
  } catch (error) {
    if (signal.aborted) return { kind: 'skipped', code: 'deadline' };
    if (error instanceof CloudPullRequestError) {
      return { kind: 'skipped', code: error.code };
    }
    throw error;
  }
  return { kind: 'refreshed' };
}

/** How many committed files get a patch in the content request. */
const CONTENT_DIFF_FILES = 20;

/**
 * Committed changes against the base, for the PR content. Best effort and
 * never waking: a sleeping sandbox gives empty inputs (fallback content).
 */
async function readContentInput(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps,
  branch: string,
): Promise<PullRequestContentInput> {
  const base = target.repository.baseBranch;
  const empty: PullRequestContentInput = {
    branchName: branch,
    baseBranch: base,
    files: [],
    diffs: [],
  };
  const query = {
    key: 'cloud' as const,
    wake: false as const,
    repoId: target.repository.coreRepoId,
    scope: 'committed' as const,
    base,
  };
  try {
    const changes = await deps.core.getSessionGitChangeSet(
      target.coreAccountId,
      target.coreSessionId,
      query,
    );
    const files = changes.files.map((file) => ({
      path: file.filePath,
      status: file.status,
    }));
    const diffs = await Promise.all(
      changes.files
        .filter((file) => !file.binary)
        .slice(0, CONTENT_DIFF_FILES)
        .map(async (file) => {
          const diff = await deps.core.getSessionGitDiff(
            target.coreAccountId,
            target.coreSessionId,
            { ...query, path: file.filePath },
          );
          return { path: file.filePath, patch: diff.patch };
        }),
    );
    return { ...empty, files, diffs };
  } catch {
    return empty;
  }
}

/** The open same-repository PR for `branch`, or null. */
async function findOpenPull(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  branch: string,
): Promise<GitHubPull | null> {
  const pulls = await listPullRequestsForHead(client, {
    owner: target.repository.owner,
    repo: target.repository.name,
    branch,
    state: 'open',
  });
  const found = selectPull(pulls, target);
  return found?.state === 'open' ? found : null;
}

/**
 * Opens the worktree's pull request, or adopts the one that already exists.
 * Refuses (`stale-state`) unless the base is the worktree's base, the head
 * branch and SHA are what the user saw, the repository at the recorded name
 * is still the recorded GitHub repository, and GitHub's branch points at that
 * SHA both before and after the PR content is generated. A 422 or a lost
 * answer re-reads the head and adopts what GitHub created; it never posts
 * twice. Past the caller's `deadlineAt` it posts nothing (`cancelled`).
 */
export async function createCloudPullRequest(
  target: CloudPullRequestTarget,
  expected: CloudPullRequestCreateExpectation,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  if (expected.expectedBaseBranch !== target.repository.baseBranch) {
    throw new CloudPullRequestError('stale-state');
  }
  const git = await readGitState(target, deps);
  // A sleeping sandbox gives no sample: the branch the worktree records must
  // then be the one the user saw (GitHub's tip still pins the SHA below).
  const branchNow = git?.branch ?? target.repository.branchName;
  if (
    branchNow !== expected.expectedHeadBranch ||
    (git !== null && git.headSha !== expected.expectedHeadSha)
  ) {
    throw new CloudPullRequestError('stale-state');
  }
  const branch = expected.expectedHeadBranch;
  const ref = { owner: target.repository.owner, repo: target.repository.name };
  try {
    const client = await deps.openGitHub(target.userId);
    // The name may now belong to another repository (renamed, then reused):
    // only the repository the project recorded may receive the PR, and only
    // from a user who may push to it (a read is not push authorization).
    const access = await getRepositoryAccess(client, ref);
    if (access?.id !== target.repository.githubRepositoryId) {
      throw new CloudPullRequestError('stale-state', {
        cause: CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
      });
    }
    if (!access.canPush) throw new CloudPullRequestError('github-forbidden');
    const requireExpectedHead = async (
      reader: GitHubUserClient,
    ): Promise<void> => {
      const head = await getBranchHead(reader, { ...ref, branch });
      if (head === null) {
        throw new CloudPullRequestError('stale-state', {
          cause: CLOUD_PULL_REQUEST_HEAD_MISSING,
        });
      }
      if (head !== expected.expectedHeadSha) {
        throw new CloudPullRequestError('stale-state');
      }
    };
    await requireExpectedHead(client);
    if ((await findOpenPull(target, client, branch)) === null) {
      const content =
        expected.content ??
        (await deps.generateContent(
          await readContentInput(target, deps, branch),
        ));
      // Content generation takes a while. The PR posts only with the user's
      // GitHub connection as it is now (a disconnect or reauth meanwhile
      // throws its typed error here and posts nothing), and only on the head
      // the content describes.
      const writer = await deps.openGitHub(target.userId);
      await requireExpectedHead(writer);
      if (
        expected.deadlineAt !== undefined &&
        deps.now() >= expected.deadlineAt
      ) {
        throw new CloudPullRequestError('cancelled');
      }
      try {
        await createPullRequest(writer, {
          ...ref,
          head: branch,
          base: target.repository.baseBranch,
          title: content.title,
          body: content.body,
        });
      } catch (error) {
        const reconcilable =
          error instanceof GitHubValidationError ||
          (error instanceof GitHubApiError &&
            (error.kind === 'network' || error.kind === 'server-error'));
        if (!reconcilable) throw error;
        if ((await findOpenPull(target, writer, branch)) === null) {
          throw error instanceof GitHubValidationError
            ? new CloudPullRequestError('no-changes', { cause: error })
            : error;
        }
      }
    }
  } catch (error) {
    throw toCloudPullRequestGitHubError(error);
  }
  return refreshCloudPullRequest(target, deps);
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

function sameRecord(stored: unknown, next: LastPullRequestV1 | null): boolean {
  if (next === null) return stored === null;
  if (typeof stored !== 'object' || stored === null) return false;
  return (
    Reflect.get(stored, 'v') === next.v &&
    Reflect.get(stored, 'number') === next.number &&
    Reflect.get(stored, 'state') === next.state &&
    Reflect.get(stored, 'headSha') === next.headSha &&
    Reflect.get(stored, 'baseBranch') === next.baseBranch &&
    Reflect.get(stored, 'mergedAt') === next.mergedAt &&
    Reflect.get(stored, 'title') === next.title &&
    Reflect.get(stored, 'checkStatus') === next.checkStatus &&
    Reflect.get(stored, 'repoId') === next.repoId &&
    Reflect.get(stored, 'repoName') === next.repoName
  );
}

/**
 * Writes `lastPullRequest` only when the PR changed (a refresh every minute
 * must not write every minute), and locks automatic branch renaming with
 * `pr-exists` through a compare-and-set that never overwrites another reason.
 */
export async function recordLastPullRequestInDatabase(
  repositoryExternalId: string,
  record: LastPullRequestV1 | null,
): Promise<void> {
  const current = await prisma.cloudWorktreeRepository.findUnique({
    where: { externalId: repositoryExternalId },
    select: { lastPullRequest: true },
  });
  if (current === null) return;
  if (!sameRecord(current.lastPullRequest, record)) {
    await prisma.cloudWorktreeRepository.update({
      where: { externalId: repositoryExternalId },
      data: {
        lastPullRequest: record === null ? Prisma.DbNull : { ...record },
      },
    });
  }
  if (record !== null) {
    await prisma.cloudWorktreeRepository.updateMany({
      where: { externalId: repositoryExternalId, branchNameLockedReason: null },
      data: { branchNameLockedReason: 'pr-exists' },
    });
  }
}

export function defaultCloudPullRequestDeps(): CloudPullRequestDeps {
  return {
    openGitHub: async (userId, signal) =>
      (await openGitHubUserClient(userId, undefined, signal)).client,
    core: getCoreFacade(),
    store: { recordLastPullRequest: recordLastPullRequestInDatabase },
    generateContent: (input) => generatePullRequestContent(input),
    now: Date.now,
  };
}
