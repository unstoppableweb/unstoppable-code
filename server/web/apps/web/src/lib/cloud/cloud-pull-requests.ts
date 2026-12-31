import { BRANCH_PR_LIMIT } from '@canopy/protocol/pull-requests';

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
  readonly repoId: string;
  readonly repoName: string;
}

export interface CloudPullRequestGitState {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstream: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly dirty: boolean;
  readonly commitsAheadOfBase: boolean | null;
}

export interface CloudPullRequestView {
  readonly status: RemoteControlPrStatus | null;
  readonly git: CloudPullRequestGitState | null;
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
  readonly signal?: AbortSignal;
  readonly skipRemoteCompare?: true;
  readonly observe?: CloudPullRequestHookObserver;
}

export interface CloudPullRequestCreateExpectation {
  readonly expectedBaseBranch: string;
  readonly expectedHeadBranch: string;
  readonly expectedHeadSha: string;
  readonly content?: { readonly title: string; readonly body: string };
  readonly deadlineAt?: number;
}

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

function coreOptions(
  deps: CloudPullRequestDeps,
): [] | [{ readonly signal: AbortSignal }] {
  return deps.signal === undefined ? [] : [{ signal: deps.signal }];
}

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
    if (!(error instanceof CoreApiError)) {
      log.warn('cloud pull request branch sample failed', {
        worktreeExternalId: target.worktreeExternalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return target.repository.branchName;
}

function selectPull(
  pulls: readonly GitHubPull[],
  target: CloudPullRequestTarget,
): GitHubPull | null {
  const own = pulls.filter(
    (pull) => pull.headRepositoryId === target.repository.githubRepositoryId,
  );
  return own.find((pull) => pull.state === 'open') ?? own[0] ?? null;
}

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

async function unresolvedThreads(
  client: GitHubUserClient,
  ref: { owner: string; repo: string; number: number },
): Promise<number | null> {
  try {
    return await countUnresolvedReviewThreads(client, ref);
  } catch (error) {
    if (
      error instanceof GitHubRateLimitedError ||
      isGitHubCloudConnectionError(error)
    ) {
      throw error;
    }
    return null;
  }
}

async function readPullRequest(
  target: CloudPullRequestTarget,
  client: GitHubUserClient,
  branch: string,
): Promise<{
  pull: GitHubPull;
  status: RemoteControlPrStatus;
  checkRuns: PullRequestCheckIdentity[];
  checksComplete: boolean;
} | null> {
  const ref = { owner: target.repository.owner, repo: target.repository.name };
  const found = await findPullForHead(target, client, branch);
  if (found === null) return null;
  const { primary: listed, related } = found;
  const open = listed.state === 'open';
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
          checkRuns.complete &&
          (combinedStatus?.sha !== pull.headSha || combinedStatus.complete),
      };
}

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
    checks: (status.checkDetails ?? [])
      .slice(0, checkRuns.length)
      .map((detail, index) => ({
        key: checkRuns[index]?.key ?? `name:${detail.name}`,
        name: detail.name,
        status:
          detail.status === 'neutral' &&
          detail.executionState !== 'neutral' &&
          detail.executionState !== 'skipped'
            ? 'attention'
            : detail.status,
        run: checkRuns[index]?.run ?? null,
      })),
    checksComplete,
    hasConflicts:
      mergeable === undefined || mergeable === 'unknown'
        ? null
        : mergeable === 'dirty',
  };
}

export async function refreshCloudPullRequestRepository(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  const refreshedAt = new Date(deps.now()).toISOString();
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
  deps.signal?.throwIfAborted();
  if (deps.observe !== undefined && hooks !== null)
    await deps.observe.observe({
      worktreeExternalId: target.worktreeExternalId,
      checkpoint: hooks,
      observed: hookObservationOf(target, found),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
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

const REFRESH_CONCURRENCY = 4;

type RepositoryRefresh =
  | { readonly ok: true; readonly view: CloudPullRequestView }
  | { readonly ok: false; readonly error: CloudPullRequestError };

export async function refreshCloudPullRequest(
  target: CloudPullRequestTarget,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  if (target.repositories === undefined) {
    return refreshCloudPullRequestRepository(target, deps);
  }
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

export interface CloudPullRequestSweepOutcome {
  readonly kind: 'refreshed' | 'skipped';
  readonly code?: string;
}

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
  const left = Math.max(1, Math.floor(options.deadlineMs - deps.now()));
  const signal = AbortSignal.timeout(left);
  try {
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

const CONTENT_DIFF_FILES = 20;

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

export async function createCloudPullRequest(
  target: CloudPullRequestTarget,
  expected: CloudPullRequestCreateExpectation,
  deps: CloudPullRequestDeps = defaultCloudPullRequestDeps(),
): Promise<CloudPullRequestView> {
  if (expected.expectedBaseBranch !== target.repository.baseBranch) {
    throw new CloudPullRequestError('stale-state');
  }
  const git = await readGitState(target, deps);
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
