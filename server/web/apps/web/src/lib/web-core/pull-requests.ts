// ---------------------------------------------------------------------------
// Web core pull requests (CAN-5707): `core.pullRequest.get`, `list` and
// `create`, `merge` (CAN-5714), `refresh` (CAN-6115) and `alignBase`
// (CAN-6093), over the cloud pull
// request service the chat panel's `/api/cloud/chats/[chatId]/pr/*` routes
// use (REG-3025). Only what the panel does is served: it never edits a pull
// request, so `update` is not.
//
// Identifiers are minted here and name the caller's own worktree: a
// `repositoryId` is one repository of a cloud worktree, a `pullRequestId`
// adds the number. They are structural, not signed: every call re-reads the
// worktree for its caller (`resolveCloudPullRequestWorktreeTarget`), so an
// identifier reaches only a worktree its caller owns. A pull request belongs
// to the worktree when its head is the recorded GitHub repository and the
// worktree's branch (sampled without waking, else recorded), as the chat
// panel finds it; any other is `notFound`.
//
// GitHub is called with the caller's own user token. Create runs the
// panel's create (head and base checks, adoption of an open PR, one post at
// most) with the caller's title and body; it never opens a draft. Merge
// runs the panel's merge (readiness, GitHub's head guard) with the
// repository's preferred method, the only one the panel merges with.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  GITHUB_INTEGRATION_ID,
  type CanopyErrorPayload,
  type CorePullRequest,
  type CorePullRequestAlignBaseParams,
  type CorePullRequestAlignBaseResult,
  type CorePullRequestCheck,
  type CorePullRequestCreateParams,
  type CorePullRequestGetParams,
  type CorePullRequestListParams,
  type CorePullRequestListResult,
  type CorePullRequestMergeParams,
  type CorePullRequestRefreshParams,
  type CorePullRequestRefreshResult,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlPullRequestRepoStatus } from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_PULL_REQUEST_DEADLINE_PASSED,
  CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
  CLOUD_PULL_REQUEST_HEAD_MISSING,
  CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
  CloudPullRequestError,
} from '@/lib/cloud/cloud-pull-request-errors';
import type {
  CloudBaseAdoption,
  CloudPullRequestMergeExpectation,
} from '@/lib/cloud/cloud-pull-request-merge';
import { cloudPullRequestRepoId } from '@/lib/cloud/cloud-pull-request-projection';
import type {
  CloudPullRequestCheckoutSelector,
  CloudPullRequestTarget,
} from '@/lib/cloud/cloud-pull-request-target';
import type {
  CloudPullRequestCreateExpectation,
  CloudPullRequestView,
} from '@/lib/cloud/cloud-pull-requests';
import { GitHubApiError } from '@/lib/github/app-client';
import type { GitHubMergeMethod } from '@/lib/github/user-pull-request-writes';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import type { GitHubUserClient } from '@/lib/github/user-client';
import {
  getCombinedStatus,
  getPullRequest,
  listCheckRuns,
  listPullRequestsForHead,
  readReviewSummary,
  type GitHubCheckRun,
  type GitHubCommitStatus,
  type GitHubPull,
} from '@/lib/github/user-pull-requests';
import { loggerFor } from '@/lib/logger';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { withIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WEB_CORE_KEYED_META,
  WebCoreError,
  type WebCoreKeyed,
} from '@/lib/web-core/operations';

export interface WebCorePullRequestDeps {
  /** Throws `CloudPullRequestError` for a worktree that is not the caller's. */
  readonly resolveTarget: (
    userId: number,
    worktreeId: string,
    repository: string | CloudPullRequestCheckoutSelector,
  ) => Promise<CloudPullRequestTarget>;
  /** The branch the worktree's pull requests are found by. */
  readonly headBranch: (target: CloudPullRequestTarget) => Promise<string>;
  readonly openGitHub: (userId: number) => Promise<GitHubUserClient>;
  readonly create: (
    target: CloudPullRequestTarget,
    expected: CloudPullRequestCreateExpectation,
  ) => Promise<CloudPullRequestView>;
  /** The panel's merge; throws `CloudPullRequestError`. */
  readonly merge: (
    target: CloudPullRequestTarget,
    expected: CloudPullRequestMergeExpectation,
  ) => Promise<unknown>;
  /** The method the panel merges with: the repository's preferred one. */
  readonly mergeMethod: (
    client: GitHubUserClient,
    target: CloudPullRequestTarget,
  ) => Promise<GitHubMergeMethod>;
  /** The panel's whole-worktree refresh; throws `CloudPullRequestError`. */
  readonly refresh: (
    target: CloudPullRequestTarget,
  ) => Promise<CloudPullRequestView>;
  /** The panel's one-repository refresh; throws `CloudPullRequestError`. */
  readonly refreshRepository: (
    target: CloudPullRequestTarget,
  ) => Promise<CloudPullRequestView>;
  /**
   * The panel's Align base after its fetch (`adoptCloudWorktreeBase`):
   * throws `CloudPullRequestError`; null when the refresh after it failed.
   */
  readonly alignBase: (
    target: CloudPullRequestTarget,
    adoption: CloudBaseAdoption,
  ) => Promise<CloudPullRequestView | null>;
  /** A GitHub or connection failure as the cloud's typed error. */
  readonly gitHubError: (error: unknown) => Promise<CloudPullRequestError>;
  readonly withIdempotency: typeof withIdempotency;
}

const log = loggerFor('web-core');

// Loaded lazily: the cloud services bring the persistence layer.
const cloud = () => import('@/lib/cloud/cloud-pull-requests');

const DEFAULT_DEPS: WebCorePullRequestDeps = {
  resolveTarget: async (userId, worktreeId, repository) =>
    (
      await import('@/lib/cloud/cloud-pull-request-target')
    ).resolveCloudPullRequestWorktreeTarget(userId, worktreeId, repository),
  headBranch: async (target) =>
    (await cloud()).readCloudPullRequestBranch(target),
  openGitHub: async (userId) =>
    (
      await (
        await import('@/lib/github/user-client')
      ).openGitHubUserClient(userId)
    ).client,
  create: async (target, expected) =>
    (await cloud()).createCloudPullRequest(target, expected),
  merge: async (target, expected) =>
    (
      await import('@/lib/cloud/cloud-pull-request-merge')
    ).mergeCloudPullRequest(target, expected),
  mergeMethod: async (client, target) =>
    (
      await import('@/lib/github/user-pull-request-writes')
    ).getPreferredMergeMethod(client, {
      owner: target.repository.owner,
      repo: target.repository.name,
    }),
  refresh: async (target) => (await cloud()).refreshCloudPullRequest(target),
  refreshRepository: async (target) =>
    (await cloud()).refreshCloudPullRequestRepository(target),
  alignBase: async (target, adoption) =>
    (
      await import('@/lib/cloud/cloud-pull-request-merge')
    ).adoptCloudWorktreeBase(target, adoption),
  gitHubError: async (error) =>
    (await cloud()).toCloudPullRequestGitHubError(error),
  withIdempotency: async (session, operation, key, params, run) =>
    (await import('@/lib/web-core/idempotency')).withIdempotency(
      session,
      operation,
      key,
      params,
      run,
    ),
};

const CREATE =
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS['core.pullRequest.create'];
const MERGE =
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS['core.pullRequest.merge'];
const ALIGN_BASE =
  CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS[
    'core.pullRequest.alignBase'
  ];

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const REPOSITORY_ID = new RegExp(`^cloudrepo1\\.(${UUID})\\.(${UUID})$`);
const PULL_REQUEST_ID = new RegExp(
  `^cloudpr1\\.(${UUID})\\.(${UUID})\\.([1-9][0-9]{0,9})$`,
);

interface RepositoryRef {
  readonly worktreeId: string;
  readonly repositoryId: string;
}

function mintWebCoreRepositoryId(target: CloudPullRequestTarget): string {
  return `cloudrepo1.${target.worktreeExternalId}.${target.repository.externalId}`;
}

function mintWebCorePullRequestId(
  target: CloudPullRequestTarget,
  number: number,
): string {
  return `cloudpr1.${target.worktreeExternalId}.${target.repository.externalId}.${number}`;
}

function parseRepositoryId(id: string): RepositoryRef {
  const match = REPOSITORY_ID.exec(id);
  if (match?.[1] === undefined || match[2] === undefined) throw invalidId();
  return { worktreeId: match[1], repositoryId: match[2] };
}

function parsePullRequestId(id: string): RepositoryRef & { number: number } {
  const match = PULL_REQUEST_ID.exec(id);
  const number = Number(match?.[3]);
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    !Number.isSafeInteger(number)
  )
    throw invalidId();
  return { worktreeId: match[1], repositoryId: match[2], number };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function invalidId(): WebCoreError {
  return refuse('invalid_argument', 'The identifier was not minted here.', {
    code: 'core.pullRequest.invalidId',
  });
}

function integrationUnavailable(): WebCoreError {
  return refuse(
    'capability_unavailable',
    'This core serves pull requests through GitHub only.',
    { code: 'core.pullRequest.integrationUnavailable' },
  );
}

function notFound(): WebCoreError {
  return refuse('not_found', 'Pull request not found.', {
    code: 'core.pullRequest.notFound',
  });
}

function deadlinePassed(): WebCoreError {
  return refuse(
    'deadline_exceeded',
    'The request deadline passed before GitHub was written.',
    { retry: { kind: 'same_idempotency_key' } },
  );
}

function projectionUnavailable(): WebCoreError {
  return refuse(
    'unavailable',
    'GitHub applied the change, but the pull request could not be read.',
    {
      code: 'core.pullRequest.projectionUnavailable',
      retry: { kind: 'same_idempotency_key' },
    },
  );
}

type Family = 'get' | 'list' | 'create' | 'merge' | 'refresh' | 'alignBase';

/**
 * A cloud refusal as the catalog's typed error, carrying the route's code and
 * rate-limit reset so a browser answers as the route's error body (CAN-6093).
 */
function fromCloud(
  error: CloudPullRequestError,
  family: Family,
  viaConnection = false,
): CanopyErrorPayload {
  const payload = fromCloudKind(error, family, viaConnection);
  // `internal` details stay redacted, as the catalog says.
  if (payload.kind === 'internal') return payload;
  return {
    ...payload,
    details: {
      reason: 'cloud_refused',
      cloudCode: error.code,
      ...(error.retryAt === null
        ? {}
        : { retryAt: error.retryAt.toISOString() }),
    },
  };
}

function fromCloudKind(
  error: CloudPullRequestError,
  family: Family,
  viaConnection: boolean,
): CanopyErrorPayload {
  const sameRequest = {
    kind: 'same_request',
    ...(error.retryAt === null
      ? {}
      : { delayMs: Math.max(0, error.retryAt.getTime() - Date.now()) }),
  } as const;
  switch (error.code) {
    case 'not-found':
    case 'repository-not-ready':
    case 'worktree-busy':
      return {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
        message: 'The worktree repository is not available.',
        retry: { kind: 'after_refresh', resource: 'workspace-repository' },
      };
    case 'github-disconnected':
    case 'github-needs-reauth':
      return {
        kind: 'failed_precondition',
        code: 'core.pullRequest.notAuthenticated',
        message: 'GitHub is not connected, or it rejected the connection.',
        retry: { kind: 'after_refresh', resource: 'github-credential' },
      };
    case 'github-forbidden':
      // No push access or no app installation: the catalog's read-only
      // repository; notFound is not a list or create code, and an app to
      // install is not a missing pull request.
      return family !== 'get' || viaConnection
        ? {
            kind: 'failed_precondition',
            code: 'core.pullRequest.repositoryUnavailable',
            message: 'GitHub did not allow this on the repository.',
            retry: { kind: 'after_refresh', resource: 'workspace-repository' },
          }
        : {
            kind: 'not_found',
            code: 'core.pullRequest.notFound',
            message:
              'GitHub has no such item, or the credential cannot see it.',
            retry: { kind: 'never' },
          };
    case 'github-rate-limited':
      return {
        kind: 'resource_exhausted',
        message: 'GitHub rate limited the request.',
        retry: sameRequest,
      };
    case 'github-unavailable':
      return {
        kind: 'unavailable',
        message: 'GitHub is unavailable.',
        retry: sameRequest,
      };
    case 'cancelled':
      // Refused before the GitHub write: nothing ran, so the same key retries.
      if (error.cause !== CLOUD_PULL_REQUEST_DEADLINE_PASSED) break;
      return {
        kind: 'deadline_exceeded',
        message: 'The request deadline passed before GitHub was written.',
        retry: { kind: 'same_idempotency_key' },
      };
    case 'stale-state':
      // The repository's merge method changed after it was read: as a method
      // this core does not merge with.
      if (
        family === 'merge' &&
        error.cause === CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED
      )
        return {
          kind: 'capability_unavailable',
          message: "The repository's merge method changed; read it again.",
          retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
        };
      // GitHub's head guard refused it, or the pull request moved since it
      // was read: a moved head, as the panel's merge reads both.
      // The pull request closed, or its base is no longer the one named.
      if (family === 'alignBase')
        return {
          kind: 'conflict',
          code: 'core.pullRequest.alignBase.baseMismatch',
          message: 'The pull request is not open on the expected base.',
          retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
        };
      if (family === 'merge')
        return {
          kind: 'conflict',
          code: 'core.pullRequest.merge.headMismatch',
          message: 'The pull request head is not at the expected commit.',
          retry: { kind: 'after_refresh', resource: 'github-branch' },
        };
      if (family !== 'create') break;
      // The recorded name now resolves to another repository: no refresh of
      // the branch clears that, as `get` refuses it.
      if (error.cause === CLOUD_PULL_REQUEST_REPOSITORY_REPLACED)
        return {
          kind: 'failed_precondition',
          code: 'core.pullRequest.repositoryUnavailable',
          message: 'The recorded name no longer names the recorded repository.',
          retry: { kind: 'after_refresh', resource: 'workspace-repository' },
        };
      if (error.cause === CLOUD_PULL_REQUEST_HEAD_MISSING)
        return {
          kind: 'failed_precondition',
          code: 'core.pullRequest.create.headMissing',
          message: 'GitHub has no such head branch.',
          retry: { kind: 'after_refresh', resource: 'github-branch' },
        };
      return {
        kind: 'conflict',
        code: 'core.pullRequest.create.headMismatch',
        message: 'The head branch is not at the expected commit.',
        retry: { kind: 'after_refresh', resource: 'github-branch' },
      };
    case 'no-changes':
      if (family !== 'create') break;
      return {
        kind: 'failed_precondition',
        code: 'core.pullRequest.create.baseRejected',
        message:
          'GitHub refused to open the pull request; the head may have no changes from the base.',
        retry: { kind: 'after_refresh', resource: 'github-branch' },
      };
    case 'merge-not-ready':
      if (family !== 'merge') break;
      return {
        kind: 'failed_precondition',
        code: 'core.pullRequest.merge.notMergeable',
        message: 'GitHub cannot merge this pull request yet.',
        retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
      };
    case 'merge-queue-required':
      if (family !== 'merge') break;
      return {
        kind: 'failed_precondition',
        code: 'core.pullRequest.merge.mergeQueueRequired',
        message: 'The base branch merges through a merge queue.',
        retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
      };
    default:
      break;
  }
  return {
    kind: 'internal',
    message: 'The pull request call failed.',
    retry: { kind: 'never' },
  };
}

/** Any failure as a typed error; a keyed call retries with its key. */
async function refusal(
  deps: WebCorePullRequestDeps,
  error: unknown,
  family: Family,
): Promise<WebCoreError> {
  if (error instanceof WebCoreError) return error;
  if (error instanceof GitHubApiError && error.kind === 'invalid-response')
    return refuse('internal', 'GitHub returned an unreadable response.');
  // Only GitHub and connection failures are the cloud's to map; anything
  // else is a defect the dispatcher answers as internal.
  if (
    !(error instanceof CloudPullRequestError) &&
    !(error instanceof GitHubApiError) &&
    !isGitHubCloudConnectionError(error)
  )
    throw error;
  const payload = fromCloud(
    error instanceof CloudPullRequestError
      ? error
      : await deps.gitHubError(error),
    family,
    isGitHubCloudConnectionError(error),
  );
  return new WebCoreError(
    (family === 'create' || family === 'merge' || family === 'alignBase') &&
      payload.retry.kind === 'same_request'
      ? {
          ...payload,
          retry: {
            kind: 'same_idempotency_key',
            ...(payload.retry.delayMs === undefined
              ? {}
              : { delayMs: payload.retry.delayMs }),
          },
        }
      : payload,
  );
}

async function guarded<T>(
  deps: WebCorePullRequestDeps,
  family: Family,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw await refusal(deps, error, family);
  }
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

const RUN_CONCLUSIONS: ReadonlyMap<
  string,
  NonNullable<CorePullRequestCheck['conclusion']>
> = new Map([
  ['success', 'success'],
  ['failure', 'failure'],
  ['cancelled', 'cancelled'],
  ['timed_out', 'timed_out'],
  ['action_required', 'action_required'],
  ['neutral', 'neutral'],
  ['skipped', 'skipped'],
  ['stale', 'neutral'],
  ['startup_failure', 'failure'],
]);

const REVIEW_DECISIONS = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  REVIEW_REQUIRED: 'review_required',
} as const;

function checkRun(run: GitHubCheckRun): CorePullRequestCheck {
  if (run.nodeId === null) throw unreadable();
  const status =
    run.status === 'in_progress' || run.status === 'completed'
      ? run.status
      : 'queued';
  return {
    checkId: run.nodeId,
    name: run.name,
    status,
    // A conclusion GitHub adds later reads as neutral.
    conclusion:
      status === 'completed'
        ? (RUN_CONCLUSIONS.get(run.conclusion ?? '') ?? 'neutral')
        : null,
    url: run.detailsUrl,
    completedAt: run.completedAt,
  };
}

function commitStatus(status: GitHubCommitStatus): CorePullRequestCheck {
  if (status.nodeId === null) throw unreadable();
  const pending =
    status.state !== 'success' &&
    status.state !== 'failure' &&
    status.state !== 'error';
  return {
    checkId: status.nodeId,
    name: status.context,
    status: pending ? 'queued' : 'completed',
    conclusion: pending
      ? null
      : status.state === 'success'
        ? 'success'
        : 'failure',
    url: status.targetUrl,
    // A status is posted in its final state, so its creation is its end.
    completedAt: pending ? null : status.createdAt,
  };
}

function unreadable(): WebCoreError {
  return refuse('internal', 'GitHub left out a field the result needs.');
}

/** Checks GitHub withholds from the credential read as none (catalog). */
async function unlessWithheld<T>(
  read: Promise<T>,
  none: T,
  context: { readonly repository: string; readonly sha: string },
): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'forbidden') {
      // Catalog-compliant, but it reads as no checks, so leave a trace.
      log.warn('web core pull request checks withheld from the credential', {
        ...context,
      });
      return none;
    }
    throw error;
  }
}

/** The full projection of `pull`, a single-pull-request read. */
async function project(
  client: GitHubUserClient,
  target: CloudPullRequestTarget,
  pull: GitHubPull,
): Promise<CorePullRequest> {
  const repo = { owner: target.repository.owner, repo: target.repository.name };
  const withheld = {
    repository: `${repo.owner}/${repo.repo}`,
    sha: pull.headSha,
  };
  const [runs, statuses, reviews] = await Promise.all([
    unlessWithheld(
      listCheckRuns(client, { ...repo, sha: pull.headSha }),
      { items: [], complete: true },
      withheld,
    ),
    unlessWithheld(
      getCombinedStatus(client, { ...repo, sha: pull.headSha }),
      { sha: pull.headSha, state: 'pending', statuses: [], complete: true },
      withheld,
    ),
    readReviewSummary(
      client,
      { ...repo, number: pull.number },
      { maxPages: REVIEW_THREAD_PAGES },
    ),
  ]);
  // shortcut: past 1,000 checks or 1,000 review threads the read fails rather
  // than answer partial counts; page further if a real pull request hits it.
  if (
    !runs.complete ||
    !statuses.complete ||
    reviews.unresolvedThreadCount === null
  )
    throw unreadable();
  const revision = Date.parse(pull.updatedAt);
  if (Number.isNaN(revision)) throw unreadable();
  return {
    pullRequestId: mintWebCorePullRequestId(target, pull.number),
    integrationId: GITHUB_INTEGRATION_ID,
    repositoryId: mintWebCoreRepositoryId(target),
    number: pull.number,
    title: pull.title,
    body: pull.body,
    url: pull.url,
    state: stateOf(pull),
    draft: pull.draft,
    baseBranch: pull.baseRef,
    baseSha: pull.baseSha,
    headBranch: pull.headRef,
    headSha: pull.headSha,
    mergeable:
      pull.mergeable === true
        ? 'mergeable'
        : pull.mergeable === false
          ? 'conflicting'
          : 'unknown',
    reviewDecision:
      reviews.decision === null ? 'none' : REVIEW_DECISIONS[reviews.decision],
    checks: [
      ...runs.items.map(checkRun),
      ...statuses.statuses.map(commitStatus),
    ],
    reviewThreadCount: reviews.threadCount,
    unresolvedReviewThreadCount: reviews.unresolvedThreadCount,
    commentCount: pull.conversationCommentCount,
    updatedAt: pull.updatedAt,
    // Second precision, as GitHub reports it.
    revision,
  };
}

/** Whether `pull` is the worktree's: its head is the worktree's branch. */
function isWorktreePull(
  pull: GitHubPull,
  target: CloudPullRequestTarget,
  branch: string,
): boolean {
  return (
    pull.headRepositoryId === target.repository.githubRepositoryId &&
    pull.headRef === branch
  );
}

/** The worktree's pull request `number`, read fresh; `notFound` for another. */
async function worktreePull(
  deps: WebCorePullRequestDeps,
  client: GitHubUserClient,
  target: CloudPullRequestTarget,
  number: number,
): Promise<GitHubPull> {
  const [pull, branch] = await Promise.all([
    getPullRequest(client, {
      owner: target.repository.owner,
      repo: target.repository.name,
      number,
    }),
    deps.headBranch(target),
  ]);
  if (!isWorktreePull(pull, target, branch)) throw notFound();
  return pull;
}

function stateOf(pull: GitHubPull): CorePullRequest['state'] {
  return pull.merged ? 'merged' : pull.state;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function getWebCorePullRequest(
  session: WebCoreSession,
  params: CorePullRequestGetParams,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequest> {
  const id = parsePullRequestId(params.pullRequestId);
  // `refresh` false may answer from a cache; this core keeps none.
  return guarded(deps, 'get', async () => {
    const target = await deps.resolveTarget(
      session.user.id,
      id.worktreeId,
      id.repositoryId,
    );
    const client = await deps.openGitHub(session.user.id);
    return project(
      client,
      target,
      await worktreePull(deps, client, target, id.number),
    );
  });
}

export async function listWebCorePullRequests(
  session: WebCoreSession,
  params: CorePullRequestListParams,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequestListResult> {
  if (params.query !== undefined)
    throw refuse(
      'capability_unavailable',
      'This core does not support pull request title search.',
    );
  if (
    params.integrationId !== null &&
    params.integrationId !== GITHUB_INTEGRATION_ID
  )
    throw integrationUnavailable();
  if (params.repositoryId === null)
    throw refuse(
      'capability_unavailable',
      'This core lists the pull requests of one worktree repository.',
      { code: 'core.pullRequest.list.scopeUnsupported' },
    );
  if (params.states.length === 0)
    throw refuse('invalid_argument', 'Select at least one state.', {
      code: 'core.pullRequest.list.invalidFilter',
    });
  const { repositoryId, states, limit } = params;
  const ref = parseRepositoryId(repositoryId);
  const after =
    params.cursor === null
      ? null
      : parseListCursor(params.cursor, repositoryId, states);
  return guarded(deps, 'list', async () => {
    const target = await deps.resolveTarget(
      session.user.id,
      ref.worktreeId,
      ref.repositoryId,
    );
    const [client, branch] = await Promise.all([
      deps.openGitHub(session.user.id),
      deps.headBranch(target),
    ]);
    const repo = {
      owner: target.repository.owner,
      repo: target.repository.name,
    };
    // Open and closed ones (merged included) are read apart, so neither
    // crowds out the other. shortcut: closed and merged come from the
    // branch's ten most recently created closed pull requests; page GitHub if
    // a branch has more.
    const reads = await Promise.all(
      (['open', 'closed'] as const)
        .filter((state) =>
          state === 'open'
            ? states.includes('open')
            : states.some((selected) => selected !== 'open'),
        )
        .map((state) =>
          listPullRequestsForHead(client, { ...repo, branch, state }),
        ),
    );
    const listed = [
      ...new Map(reads.flat().map((pull) => [pull.number, pull])).values(),
    ];
    const matched = listed
      .filter(
        (pull) =>
          isWorktreePull(pull, target, branch) &&
          states.includes(stateOf(pull)) &&
          // An unparsable time could neither sort nor mint a cursor.
          !Number.isNaN(Date.parse(pull.updatedAt)),
      )
      .sort(
        (a, b) =>
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
          b.number - a.number,
      );
    // At most a page (10) is projected; the cursor says what is left.
    const remaining =
      after === null
        ? matched
        : matched.filter((pull) => isPast(listPosition(pull), after));
    const selected = remaining.slice(0, Math.min(limit, LIST_PAGE_MAX));
    const last = selected.at(-1);
    // A few at a time: each projection is itself several GitHub reads.
    // shortcut: a page costs about five reads per pull request, up to 10,
    // and one unreadable pull request fails the page; project
    // lazily if a branch ever carries many open ones.
    const pullRequests: CorePullRequest[] = [];
    for (let at = 0; at < selected.length; at += LIST_CONCURRENCY) {
      const batch = await Promise.all(
        selected.slice(at, at + LIST_CONCURRENCY).map(async (pull) => {
          // A listed pull request carries no mergeability.
          const fresh = await getPullRequest(client, {
            ...repo,
            number: pull.number,
          });
          // It may have closed or merged since it was listed.
          return states.includes(stateOf(fresh))
            ? project(client, target, fresh)
            : null;
        }),
      );
      for (const pull of batch) if (pull !== null) pullRequests.push(pull);
    }
    return {
      pullRequests,
      nextCursor:
        last !== undefined && selected.length < remaining.length
          ? mintListCursor(listPosition(last), repositoryId, states)
          : null,
    };
  });
}

// A cursor is the last pull request a page answered (its update time and
// number), bound to the repository and states. Each page reads GitHub afresh,
// as the catalog allows: one updated between pages moves ahead of the cursor,
// so it is not repeated, and if no page had answered it yet it is skipped
// until the list is read again from the start.
const LIST_CURSOR = /^cloudprc1\.(\d{1,15})\.(\d{1,10})\.([\w-]{22})$/;

interface ListPosition {
  readonly updatedAt: number;
  readonly number: number;
}

function listPosition(pull: GitHubPull): ListPosition {
  return { updatedAt: Date.parse(pull.updatedAt), number: pull.number };
}

/** Whether `position` sorts after `cursor`: older, or as old and lower. */
function isPast(position: ListPosition, cursor: ListPosition): boolean {
  return (
    position.updatedAt < cursor.updatedAt ||
    (position.updatedAt === cursor.updatedAt && position.number < cursor.number)
  );
}

/** Binds a cursor to its params; not a signature, as it grants nothing. */
function listCursorDigest(
  repositoryId: string,
  states: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([repositoryId, [...new Set(states)].sort()]))
    .digest('base64url')
    .slice(0, 22);
}

function mintListCursor(
  position: ListPosition,
  repositoryId: string,
  states: readonly string[],
): string {
  return `cloudprc1.${position.updatedAt}.${position.number}.${listCursorDigest(repositoryId, states)}`;
}

function parseListCursor(
  cursor: string,
  repositoryId: string,
  states: readonly string[],
): ListPosition {
  const match = LIST_CURSOR.exec(cursor);
  if (match === null || match[3] !== listCursorDigest(repositoryId, states))
    throw refuse(
      'invalid_argument',
      'The cursor was not minted here for these params.',
      { code: 'core.pullRequest.list.invalidFilter' },
    );
  return { updatedAt: Number(match[1]), number: Number(match[2]) };
}

const LIST_CONCURRENCY = 4;
// Ten pages of 100 review threads, as many as the check runs read.
const REVIEW_THREAD_PAGES = 10;
// Smaller than the desktop host's 25: each item is about five GitHub reads.
const LIST_PAGE_MAX = 10;
const FULL_SHA = /^[0-9a-f]{40}$/;
const GITHUB_TITLE_MAX = 256;
const GITHUB_BODY_MAX = 65_536;

export async function createWebCorePullRequest(
  session: WebCoreSession,
  params: WebCoreKeyed<CorePullRequestCreateParams>,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequest> {
  if (params.integrationId !== GITHUB_INTEGRATION_ID)
    throw integrationUnavailable();
  const ref = parseRepositoryId(params.repositoryId);
  const { title, body = '' } = params;
  // The panel's create_auto generates the title and body together, so a body
  // alone has nothing to be generated around.
  if (title === undefined && params.body !== undefined)
    throw refuse(
      'capability_unavailable',
      'This core generates the title and body together: give a title, or neither.',
    );
  // GitHub refuses a blank title with a 422 the panel's create reads as no changes.
  if (title?.trim() === '')
    throw refuse('invalid_argument', 'Name the pull request.');
  // GitHub's own limits, below the catalog's; past them its 422 would read
  // as a refused base. UTF-16 units over-count astral characters, which errs
  // on refusing early rather than reaching that 422.
  if ((title?.length ?? 0) > GITHUB_TITLE_MAX || body.length > GITHUB_BODY_MAX)
    throw refuse(
      'invalid_argument',
      'GitHub takes a title of at most 256 characters and a body of at most 65,536.',
    );
  if (params.headBranch.trim() === '' || params.baseBranch.trim() === '')
    throw refuse('invalid_argument', 'Name a head and a base branch.', {
      code: 'core.pullRequest.create.invalidBranch',
    });
  const expectedHeadSha = params.expectedHeadSha.toLowerCase();
  // shortcut: the panel's create compares whole commits, so a prefix is
  // refused; resolve it against GitHub's head if a caller needs one.
  if (!FULL_SHA.test(expectedHeadSha))
    throw refuse('capability_unavailable', 'Name the full head commit.');
  // The panel never opens a draft; this core adds no capability it lacks.
  if (params.draft)
    throw refuse('capability_unavailable', 'This core opens no drafts.');
  // The owner gate runs on every call, a same-key replay included.
  const target = await guarded(deps, 'create', async () => {
    const resolved = await deps.resolveTarget(
      session.user.id,
      ref.worktreeId,
      ref.repositoryId,
    );
    // The panel opens pull requests into the worktree's tracked base only.
    if (params.baseBranch !== resolved.repository.baseBranch)
      throw refuse(
        'failed_precondition',
        "This worktree's pull requests target its base branch.",
        {
          code: 'core.pullRequest.create.baseRejected',
          retry: { kind: 'after_refresh', resource: 'github-branch' },
        },
      );
    return resolved;
  });
  return deps.withIdempotency(
    session,
    { name: 'core.pullRequest.create', result: CREATE.result },
    params._meta.idempotencyKey,
    // Digested as used, so a retry differing only in the SHA's case replays.
    { ...params, expectedHeadSha },
    async () => {
      const view = await guarded(deps, 'create', async () => {
        // Checked here and again by the panel's create just before its post:
        // the resolve and its reads ahead of it can outlast the deadline.
        const { deadlineAt } = params._meta;
        if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
          throw deadlinePassed();
        try {
          // An open pull request for the head is adopted as it is: the
          // caller's title and body are posted only for a new one. Without
          // a title the panel's create generates both, as its create_auto.
          return await deps.create(target, {
            expectedBaseBranch: params.baseBranch,
            expectedHeadBranch: params.headBranch,
            expectedHeadSha,
            ...(title === undefined ? {} : { content: { title, body } }),
            ...(deadlineAt === undefined
              ? {}
              : { deadlineAt: Date.parse(deadlineAt) }),
          });
        } catch (error) {
          if (
            error instanceof CloudPullRequestError &&
            error.code === 'cancelled'
          )
            throw deadlinePassed();
          // The panel's create answers a foreign head branch as a moved
          // head. It reads the same non-waking sample (else the recorded
          // branch), so this re-sample agrees with what it compared.
          if (
            error instanceof CloudPullRequestError &&
            error.code === 'stale-state' &&
            params.headBranch !== (await deps.headBranch(target))
          )
            throw refuse(
              'invalid_argument',
              "This worktree's pull requests come from its own branch.",
              { code: 'core.pullRequest.create.invalidBranch' },
            );
          throw error;
        }
      });
      const number = view.status?.number;
      if (number === undefined || number === null)
        throw projectionUnavailable();
      try {
        const client = await deps.openGitHub(session.user.id);
        const pull = await getPullRequest(client, {
          owner: target.repository.owner,
          repo: target.repository.name,
          number,
        });
        // The refresh re-samples the branch, and a list GitHub had not yet
        // updated can name an older, closed one: answer only the open pull
        // request from the caller's head.
        if (
          stateOf(pull) !== 'open' ||
          !isWorktreePull(pull, target, params.headBranch)
        )
          throw projectionUnavailable();
        return await project(client, target, pull);
      } catch (error) {
        // A typed refusal (a partial read) would answer the same on retry.
        if (error instanceof WebCoreError) throw error;
        log.warn('web core pull request projection failed after create', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw projectionUnavailable();
      }
    },
  );
}

export async function mergeWebCorePullRequest(
  session: WebCoreSession,
  params: WebCoreKeyed<CorePullRequestMergeParams>,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequest> {
  const id = parsePullRequestId(params.pullRequestId);
  const expectedHeadSha = params.expectedHeadSha.toLowerCase();
  // shortcut: as create, a prefix is refused; resolve it if a caller needs one.
  if (!FULL_SHA.test(expectedHeadSha))
    throw refuse('capability_unavailable', 'Name the full head commit.');
  // The owner gate runs on every call, a same-key replay included.
  const target = await guarded(deps, 'merge', () =>
    deps.resolveTarget(session.user.id, id.worktreeId, id.repositoryId),
  );
  return deps.withIdempotency(
    session,
    { name: 'core.pullRequest.merge', result: MERGE.result },
    params._meta.idempotencyKey,
    { ...params, expectedHeadSha },
    async () => {
      await guarded(deps, 'merge', async () => {
        const client = await deps.openGitHub(session.user.id);
        const [pull, method] = await Promise.all([
          worktreePull(deps, client, target, id.number),
          deps.mergeMethod(client, target),
        ]);
        if (pull.headSha !== expectedHeadSha)
          throw refuse(
            'conflict',
            'The pull request head is not at the expected commit.',
            {
              code: 'core.pullRequest.merge.headMismatch',
              retry: { kind: 'after_refresh', resource: 'github-branch' },
            },
          );
        // Merged at that head, as after a lost answer: the panel's merge
        // counts it as done, though merging moved the revision.
        if (!pull.merged) {
          if (Date.parse(pull.updatedAt) !== params.expectedRevision)
            throw refuse(
              'conflict',
              'The pull request changed since it was read.',
              {
                code: 'core.pullRequest.merge.revisionConflict',
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.pullRequest.get',
                },
              },
            );
          // The panel merges with the repository's preferred method only,
          // which is also what an omitted strategy means.
          if (params.strategy !== undefined && params.strategy !== method)
            throw refuse(
              'capability_unavailable',
              `This core merges this repository's pull requests by ${method} only.`,
            );
          if (pull.state !== 'open')
            throw refuse('failed_precondition', 'The pull request is closed.', {
              code: 'core.pullRequest.merge.notMergeable',
              retry: {
                kind: 'after_refresh',
                resource: 'core.pullRequest.get',
              },
            });
        }
        // Checked here and again by the panel's merge right before its write:
        // the store and these reads can outlast the deadline.
        const { deadlineAt } = params._meta;
        if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
          throw deadlinePassed();
        await deps.merge(target, {
          expectedPrNumber: pull.number,
          // The panel's merge refuses pins the pull request no longer has.
          expectedBaseBranch: params.expectedBaseBranch ?? pull.baseRef,
          expectedHeadBranch: params.expectedHeadBranch ?? pull.headRef,
          expectedHeadSha,
          // Exactly the method checked above, never another one GitHub prefers by then.
          method: params.strategy ?? method,
          ...(deadlineAt === undefined
            ? {}
            : { deadlineAt: Date.parse(deadlineAt) }),
        });
      });
      try {
        const client = await deps.openGitHub(session.user.id);
        const merged = await getPullRequest(client, {
          owner: target.repository.owner,
          repo: target.repository.name,
          number: id.number,
        });
        // A read that started before the merge can still show it open: never
        // answer (and store under the key) anything but the merged head.
        if (!merged.merged || merged.headSha !== expectedHeadSha)
          throw projectionUnavailable();
        return await project(client, target, merged);
      } catch (error) {
        if (error instanceof WebCoreError) throw error;
        log.warn('web core pull request projection failed after merge', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw projectionUnavailable();
      }
    },
  );
}

/**
 * The panel's refresh (`pr/refresh`): every repository of the worktree, or
 * the one `repoId` names, read with the caller's token and recorded as each
 * repository's last pull request; never waking the sandbox. Each repository
 * answers the pull request found by reference, which `get` reads in full,
 * and the eligibility the panel decided.
 */
export async function refreshWebCorePullRequests(
  session: WebCoreSession,
  params: CorePullRequestRefreshParams,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequestRefreshResult> {
  const { scope, repoId, revision } = params;
  const unserved = unservedScope(
    session,
    scope,
    ['workspaceId', 'worktreeId'],
    ['workspaceId', 'worktreeId'],
  );
  if (unserved !== null) throw unserved;
  return guarded(deps, 'refresh', async () => {
    const target = await deps.resolveTarget(
      session.user.id,
      scope.worktreeId,
      repoId === undefined
        ? { workspaceId: scope.workspaceId, everyRepository: true }
        : { workspaceId: scope.workspaceId, repoId },
    );
    const view =
      repoId === undefined
        ? await deps.refresh(target)
        : await deps.refreshRepository(target);
    return refreshResult(target, view, revision);
  });
}

/** A panel refresh in protocol types, as `core.pullRequest.refresh` answers. */
function refreshResult(
  target: CloudPullRequestTarget,
  view: CloudPullRequestView,
  revision: CorePullRequestRefreshParams['revision'],
): CorePullRequestRefreshResult {
  const repositories = target.repositories ?? [target.repository];
  return {
    repositories: view.actions.repos.map((row) => {
      const repository = repositories.find(
        (entry) => cloudPullRequestRepoId(entry) === row.repoId,
      );
      if (repository === undefined) throw unreadable();
      const owned = { ...target, repository };
      const pullRequest = refreshSummary(row.status ?? null, revision);
      return {
        repositoryId: mintWebCoreRepositoryId(owned),
        ...(revision === undefined ? {} : { repoId: row.repoId }),
        repoName: row.repoName,
        available: row.prLookupAvailable === true,
        pullRequestId:
          pullRequest === null
            ? null
            : mintWebCorePullRequestId(owned, pullRequest.number),
        pullRequest,
        baseBranch: row.baseBranch ?? null,
        headBranch: row.headBranch,
        headSha: row.headSha ?? null,
        prHeadSha: row.prHeadSha ?? null,
        // Absent for a repository whose read was refused.
        dirty: row.dirty === true,
        ahead: row.ahead ?? null,
        behind: row.behind ?? null,
        published: row.published === true,
        commitsAheadOfBase: row.commitsAhead ?? null,
        canCreate: row.canCreate,
        ...(row.createBlockedReason === undefined
          ? {}
          : { createBlockedReason: row.createBlockedReason }),
        canMerge: row.canMerge,
        ...(row.mergeBlockedReason === undefined
          ? {}
          : { mergeBlockedReason: row.mergeBlockedReason }),
        mergeWarning: row.mergeWarning,
      };
    }),
    refreshedAt: view.refreshedAt,
    ...(revision === undefined
      ? {}
      : {
          checkout:
            view.git === null
              ? null
              : { branch: view.git.branch, upstream: view.git.upstream },
        }),
  };
}

/**
 * The panel's Align base (`pr/action` `update_base_branch`) after the
 * caller's `worker.git.fetch`: the open pull request is read again and must
 * still target `baseBranch`, the fetched base must support the committed
 * comparison, then the repository records it and the worktree is refreshed
 * as the route's answer is. The route's check before its own fetch is not
 * repeated here: the fetch is the caller's read, and this check after it
 * decides. Keyed, so a retried click replays the answer.
 */
export async function alignWebCorePullRequestBase(
  session: WebCoreSession,
  params: WebCoreKeyed<CorePullRequestAlignBaseParams>,
  deps: WebCorePullRequestDeps = DEFAULT_DEPS,
): Promise<CorePullRequestAlignBaseResult> {
  const id = parseRepositoryId(params.repositoryId);
  // The owner gate runs on every call, a same-key replay included. Every
  // repository is listed so the refresh answers the whole worktree, as the
  // route's does.
  const target = await guarded(deps, 'alignBase', () =>
    deps.resolveTarget(session.user.id, id.worktreeId, {
      repoId: id.repositoryId,
      everyRepository: true,
    }),
  );
  return deps.withIdempotency(
    session,
    { name: 'core.pullRequest.alignBase', result: ALIGN_BASE.result },
    params._meta.idempotencyKey,
    params,
    async () => {
      const view = await guarded(deps, 'alignBase', () =>
        deps.alignBase(target, {
          expectedPrNumber: params.expectedPrNumber,
          baseBranch: params.baseBranch,
          ...(params._meta.deadlineAt === undefined
            ? {}
            : { deadlineAt: Date.parse(params._meta.deadlineAt) }),
        }),
      );
      return {
        refresh:
          view === null
            ? null
            : refreshResult(
                target,
                view,
                2, // The align-base response still promises the revision 2 shape.
              ),
      };
    },
  );
}

const REFRESH_REVIEW_DECISIONS = {
  approved: 'approved',
  'changes-requested': 'changes_requested',
  pending: 'review_required',
  none: 'none',
} as const;

/** The panel's status of a repository's pull request in the family's terms. */
function refreshSummary(
  status: RemoteControlPullRequestRepoStatus | null,
  revision: CorePullRequestRefreshParams['revision'],
): NonNullable<
  CorePullRequestRefreshResult['repositories'][number]['pullRequest']
> | null {
  if (typeof status?.number !== 'number') return null;
  const { number, url, title, state } = status;
  // Second precision, as `get` projects it.
  const updated = Date.parse(status.updatedAt ?? '');
  // The panel's status always carries these with a number.
  if (
    url === undefined ||
    url === null ||
    title === undefined ||
    Number.isNaN(updated)
  )
    throw unreadable();
  if (
    state !== 'open' &&
    state !== 'draft' &&
    state !== 'closed' &&
    state !== 'merged'
  )
    throw unreadable();
  return {
    number,
    url,
    state: state === 'draft' ? 'open' : state,
    draft: state === 'draft',
    title,
    // Absent reads as none, as the panel reads it.
    checkStatus: status.checkStatus ?? 'none',
    checks: (status.checkDetails ?? []).map((check) => ({
      name: check.name,
      status: check.status,
      url: check.detailsUrl ?? null,
      ...(revision === undefined || check.executionState === undefined
        ? {}
        : { executionState: check.executionState }),
    })),
    reviewDecision: REFRESH_REVIEW_DECISIONS[status.reviewStatus ?? 'none'],
    hasConflicts: status.hasConflicts === true,
    mergeReady: status.mergeReady === true,
    unresolvedReviewThreadCount: status.unresolvedReviewThreadCount ?? null,
    revision: updated,
    ...(revision === CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION
      ? {
          additions: status.additions,
          deletions: status.deletions,
          relatedPullRequests: status.relatedPullRequests,
        }
      : {}),
    // Revision 2: what the panel shows that the summary leaves out.
    ...(revision === undefined
      ? {}
      : {
          ...(status.baseRefName === undefined
            ? {}
            : { baseBranch: status.baseRefName }),
          labels: status.labels ?? [],
          commentCount: status.commentCount ?? 0,
          updatedAt: status.updatedAt,
        }),
  };
}

export const WEB_CORE_PULL_REQUEST_OPERATIONS = {
  'core.pullRequest.get': defineWebCoreOperation(
    'core.pullRequest.get',
    CORE_PULL_REQUEST_QUERY_DEFINITIONS['core.pullRequest.get'],
    ({ session, params }) => getWebCorePullRequest(session, params),
    isCloudGitEnabled,
  ),
  'core.pullRequest.list': defineWebCoreOperation(
    'core.pullRequest.list',
    CORE_PULL_REQUEST_QUERY_DEFINITIONS['core.pullRequest.list'],
    ({ session, params }) => listWebCorePullRequests(session, params),
    isCloudGitEnabled,
  ),
  'core.pullRequest.create': defineWebCoreOperation(
    'core.pullRequest.create',
    { ...CREATE, params: CREATE.params.extend(WEB_CORE_KEYED_META) },
    ({ session, params }) => createWebCorePullRequest(session, params),
    isCloudGitEnabled,
  ),
  'core.pullRequest.merge': defineWebCoreOperation(
    'core.pullRequest.merge',
    { ...MERGE, params: MERGE.params.extend(WEB_CORE_KEYED_META) },
    ({ session, params }) => mergeWebCorePullRequest(session, params),
    isCloudGitEnabled,
  ),
  'core.pullRequest.refresh': defineWebCoreOperation(
    'core.pullRequest.refresh',
    CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS[
      'core.pullRequest.refresh'
    ],
    ({ session, params }) => refreshWebCorePullRequests(session, params),
    isCloudGitEnabled,
  ),
  'core.pullRequest.alignBase': defineWebCoreOperation(
    'core.pullRequest.alignBase',
    { ...ALIGN_BASE, params: ALIGN_BASE.params.extend(WEB_CORE_KEYED_META) },
    ({ session, params }) => alignWebCorePullRequestBase(session, params),
    isCloudGitEnabled,
  ),
};
