// ---------------------------------------------------------------------------
// Browser requests to the cloud pull request routes (REG-3025).
//
// One POST per call to `/api/cloud/chats/:chatId/pr/:action`. A refusal is a
// `CloudPullRequestRequestError` carrying the allowlisted `code` and, for a
// rate limit, its reset; its message is always local copy, never the body's
// own text.
//
// With the web core client on, the panel's refresh is
// `core.pullRequest.refresh` on the web core connection instead (CAN-6093),
// its revision 2 result mapped back to the route's body and its refusal to
// the route's error; Create PR and Merge are `core.pullRequest.create` and
// `merge` on the ids that refresh listed, answered by the refresh that
// follows. Push and Pull are `worker.git.push` and `pull`, a step still
// running followed by `core.operation.get` and cancelled by
// `core.operation.cancel`. Commit, its Push and Pull variants and the header's
// Create PR run `pr/action`'s one-step-per-request chain as those operations
// and `worker.git.commit` (revision 2: the head it left), then
// `core.pullRequest.create`. Align base is `worker.git.fetch`, then
// `core.pullRequest.alignBase`. Offline they fail as an unreadable answer;
// there is no route fallback.
// ---------------------------------------------------------------------------

import {
  CoreOperationGetResultSchema,
  CorePullRequestAlignBaseResultSchema,
  CorePullRequestRefreshResultSchema,
  GITHUB_INTEGRATION_ID,
  WorkerGitCommitResultSchema,
  WorkerGitOperationHandleSchema,
  WorkerGitPullResultSchema,
  type CanopyErrorPayload,
  type CorePullRequestRefreshResult,
} from '@canopy/protocol/canopy-core';
import type {
  RemoteControlPrActionPayload,
  RemoteControlPrStatus,
  RemoteControlPullRequestRepoStatus,
  RemoteControlWorktreePrActionsState,
} from '@canopy/protocol/remote-control/shell';
import { z } from 'zod';
import { keyedParams } from '@/components/chat/web-core-requests';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  CLOUD_PULL_REQUEST_ERROR_COPY,
  readCloudPullRequestErrorCode,
  type CloudPullRequestErrorCode,
} from '@/lib/cloud/cloud-pull-request-errors';
import { isUuid } from '@/lib/uuid';

export type CloudPullRequestRoute = 'refresh' | 'create';

export interface CloudPullRequestGitStateView {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly upstream: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly dirty: boolean;
  /** Commits the tracked base does not have; null when unknown. */
  readonly commitsAheadOfBase?: boolean | null;
}

export interface CloudPullRequestViewResponse {
  readonly status: RemoteControlPrStatus | null;
  readonly git: CloudPullRequestGitStateView | null;
  /** The action row's eligibility; absent from servers without actions. */
  readonly actions?: RemoteControlWorktreePrActionsState;
  readonly refreshedAt: string;
}

export type CloudPullRequestActionRoute = 'pr/action' | 'git/push' | 'git/pull';

/** A step of a git action chain, as a pending answer names it. */
export type CloudPullRequestActionStep = 'pull' | 'commit' | 'push' | 'create';

export interface CloudPullRequestActionResponse {
  /**
   * The action is not finished: resend to carry on. With `operationId` the
   * step is still running; without, the chain stopped before `step`.
   */
  readonly pending: boolean;
  /** Core's operation for the running step; null at a step boundary. */
  readonly operationId?: string | null;
  /** Which step of a `pr/action` chain is running, or starts next. */
  readonly step?: CloudPullRequestActionStep;
  /** At a step boundary: the head the next step starts from. */
  readonly headSha?: string;
  readonly view: CloudPullRequestViewResponse | null;
}

/** What the cloud adapter calls for `pr.refresh` and `pr.create`. */
export interface CloudPullRequestCreateInput {
  /** The worktree's tracked base branch as the user sees it. */
  readonly expectedBaseBranch: string;
}

export interface CloudPullRequestPort {
  refresh(chatExternalId: string, worktreeLocalId: string): Promise<void>;
  create(
    chatExternalId: string,
    worktreeLocalId: string,
    input: CloudPullRequestCreateInput,
  ): Promise<void>;
  /** One action of the shared row (`pr.action`). */
  action(
    chatExternalId: string,
    worktreeLocalId: string,
    payload: RemoteControlPrActionPayload,
  ): Promise<void>;
}

const GENERIC_FAILURE = "Couldn't update the pull request. Try again.";

export class CloudPullRequestRequestError extends Error {
  /** Null when the server's answer carried no allowlisted code. */
  readonly code: CloudPullRequestErrorCode | null;
  readonly retryAt: Date | null;

  constructor(code: CloudPullRequestErrorCode | null, retryAt: Date | null) {
    super(
      code === null ? GENERIC_FAILURE : CLOUD_PULL_REQUEST_ERROR_COPY[code],
    );
    this.name = 'CloudPullRequestRequestError';
    this.code = code;
    this.retryAt = retryAt;
  }
}

const gitStateSchema = z.object({
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  upstream: z.string().nullable(),
  ahead: z.number().nullable(),
  behind: z.number().nullable(),
  dirty: z.boolean(),
  commitsAheadOfBase: z.boolean().nullable().optional(),
});

// The status is the shared, lenient-read `RemoteControlPrStatus`: its readers already
// tolerate absent fields, so only its identity is checked here.
const statusSchema = z
  .object({ worktreeLocalId: z.string() })
  .passthrough()
  .transform((value): RemoteControlPrStatus => value);

// The action state is the shared Portal vocabulary, decided server-side and
// read by the shared row's own lenient logic; only its shape is checked.
const actionsSchema = z
  .object({
    busy: z.boolean(),
    repos: z.array(
      z
        .object({
          repoId: z.string(),
          repoName: z.string(),
          headBranch: z.string(),
          canCreate: z.boolean(),
          canMerge: z.boolean(),
          mergeWarning: z.boolean(),
        })
        .passthrough(),
    ),
  })
  .transform((value): RemoteControlWorktreePrActionsState => value);

const viewSchema = z.object({
  status: statusSchema.nullable(),
  git: gitStateSchema.nullable(),
  actions: actionsSchema.optional(),
  refreshedAt: z.string(),
});

const actionResponseSchema = z.object({
  pending: z.boolean(),
  operationId: z.string().min(1).max(128).nullable().optional(),
  step: z.enum(['pull', 'commit', 'push', 'create']).optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  view: viewSchema.nullable(),
});

const cancelResponseSchema = z.object({ cancelled: z.literal(true) });

function retryAtOf(body: unknown): Date | null {
  if (typeof body !== 'object' || body === null) return null;
  const raw: unknown = Reflect.get(body, 'retryAt');
  if (typeof raw !== 'string') return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time) : null;
}

async function post<T>(
  chatExternalId: string,
  path: string,
  body: Readonly<Record<string, unknown>>,
  schema: z.ZodType<T>,
): Promise<T> {
  if (!isUuid(chatExternalId)) {
    throw new CloudPullRequestRequestError('not-found', null);
  }
  let response: Response;
  try {
    response = await fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(chatExternalId)}/${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  } catch {
    throw new CloudPullRequestRequestError(null, null);
  }
  const raw: unknown = await response.json().catch((): null => null);
  if (!response.ok) {
    throw new CloudPullRequestRequestError(
      readCloudPullRequestErrorCode(raw),
      retryAtOf(raw),
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new CloudPullRequestRequestError(null, null);
  return parsed.data;
}

export function requestCloudPullRequest(
  chatExternalId: string,
  route: CloudPullRequestRoute,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestViewResponse> {
  return post(chatExternalId, `pr/${route}`, body, viewSchema);
}

/** One action route; `pending` asks the caller to resend the same body. */
export function requestCloudPullRequestAction(
  chatExternalId: string,
  route: CloudPullRequestActionRoute,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestActionResponse> {
  return post(chatExternalId, route, body, actionResponseSchema);
}

/**
 * Cancels the worktree's running git operation (the header's ✕), in the
 * repository `repoId` names when the worktree has several (REG-3023).
 */
export async function requestCloudGitCancel(
  chatExternalId: string,
  operationId: string,
  repoId?: string,
): Promise<void> {
  await post(
    chatExternalId,
    'git/cancel',
    { operationId, ...(repoId === undefined ? {} : { repoId }) },
    cancelResponseSchema,
  );
}

/** The worktree `core.pullRequest.refresh` reads: its project and itself. */
export interface CloudPullRequestRefreshScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

// The operations' own pin checks, which the routes answer as moved state.
const MOVED_STATE_CODES: ReadonlySet<string> = new Set([
  'core.pullRequest.create.baseRejected',
  'core.pullRequest.create.invalidBranch',
  'core.pullRequest.merge.headMismatch',
  'core.pullRequest.merge.revisionConflict',
  'worker.git.commit.headChanged',
  'worker.git.pull.headChanged',
  'worker.git.push.headChanged',
]);

/** A web core refusal as the error the route's body would have made. */
export function cloudPullRequestErrorFromWebCore(
  // An operation record's error names its code as any string.
  payload: Pick<CanopyErrorPayload, 'details'> & { readonly code?: string },
): CloudPullRequestRequestError {
  const { details } = payload;
  const body =
    typeof details === 'object' && details !== null
      ? {
          code: Reflect.get(details, 'cloudCode'),
          retryAt: Reflect.get(details, 'retryAt'),
        }
      : null;
  return new CloudPullRequestRequestError(
    readCloudPullRequestErrorCode(body) ??
      (MOVED_STATE_CODES.has(payload.code ?? '') ? 'stale-state' : null),
    retryAtOf(body),
  );
}

type RefreshRow = CorePullRequestRefreshResult['repositories'][number];
type RefreshSummary = NonNullable<RefreshRow['pullRequest']>;

const REVIEW_STATUS = {
  approved: 'approved',
  changes_requested: 'changes-requested',
  review_required: 'pending',
  none: 'none',
} as const;

/** The route's status of one repository's pull request. */
function repoStatus(
  summary: RefreshSummary,
): RemoteControlPullRequestRepoStatus {
  return {
    number: summary.number,
    url: summary.url,
    state: summary.draft ? 'draft' : summary.state,
    ...(summary.baseBranch === undefined
      ? {}
      : { baseRefName: summary.baseBranch }),
    title: summary.title,
    checkStatus: summary.checkStatus,
    checkDetails: summary.checks.map(({ executionState, ...check }) => ({
      name: check.name,
      status: check.status,
      detailsUrl: check.url,
      ...(executionState === undefined ? {} : { executionState }),
    })),
    reviewStatus: REVIEW_STATUS[summary.reviewDecision],
    labels: summary.labels ?? [],
    hasConflicts: summary.hasConflicts,
    commentCount: summary.commentCount,
    updatedAt: summary.updatedAt,
    mergeReady: summary.mergeReady,
    additions: summary.additions,
    deletions: summary.deletions,
    relatedPullRequests: summary.relatedPullRequests,
    ...(summary.unresolvedReviewThreadCount === null
      ? {}
      : { unresolvedReviewThreadCount: summary.unresolvedReviewThreadCount }),
  };
}

/** The route's action row of one repository; a refused read offers nothing. */
function actionRow(
  row: RefreshRow,
  repoId: string,
): RemoteControlWorktreePrActionsState['repos'][number] {
  const shown = {
    repoId,
    repoName: row.repoName,
    status: row.pullRequest === null ? null : repoStatus(row.pullRequest),
    prLookupAvailable: row.available,
    ...(row.baseBranch === null ? {} : { baseBranch: row.baseBranch }),
    headBranch: row.headBranch,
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
  if (!row.available) return shown;
  return {
    ...shown,
    headSha: row.headSha,
    prHeadSha: row.prHeadSha,
    dirty: row.dirty,
    ahead: row.ahead,
    behind: row.behind,
    published: row.published,
    ...(row.commitsAheadOfBase === null
      ? {}
      : { commitsAhead: row.commitsAheadOfBase }),
  };
}

/** A whole-worktree refresh's revision 2 result as the route's body. */
function routeBody(
  result: CorePullRequestRefreshResult,
  worktreeLocalId: string,
): unknown {
  const { checkout, repositories } = result;
  const [root] = repositories;
  const actions = repositories.flatMap((row) =>
    row.repoId === undefined ? [] : [actionRow(row, row.repoId)],
  );
  // Without revision 2 output the route's body cannot be rebuilt.
  if (
    root === undefined ||
    checkout === undefined ||
    actions.length !== repositories.length
  )
    return null;
  const statusRepos = actions.map((action) => ({
    repoId: action.repoId,
    repoName: action.repoName,
    prLookupAvailable: action.prLookupAvailable,
    status: action.status,
  }));
  const rootStatus = actions[0]?.status ?? null;
  // The root's pull request, as the route's status names it.
  const top =
    rootStatus === null
      ? null
      : {
          worktreeLocalId,
          number: rootStatus.number,
          url: rootStatus.url,
          state: rootStatus.state,
          ...(rootStatus.baseRefName === undefined
            ? {}
            : { baseBranch: rootStatus.baseRefName }),
          // The pull request was found by this branch.
          headBranch: root.headBranch,
          title: rootStatus.title,
          checkStatus: rootStatus.checkStatus,
          checkDetails: rootStatus.checkDetails,
          reviewStatus: rootStatus.reviewStatus,
          hasConflicts: rootStatus.hasConflicts,
          commentCount: rootStatus.commentCount,
          updatedAt: rootStatus.updatedAt,
          labels: rootStatus.labels,
          mergeReady: rootStatus.mergeReady,
          additions: rootStatus.additions,
          deletions: rootStatus.deletions,
          relatedPullRequests: rootStatus.relatedPullRequests,
        };
  return {
    status:
      repositories.length === 1
        ? top === null
          ? null
          : { ...top, repos: statusRepos }
        : { ...(top ?? { worktreeLocalId }), repos: statusRepos },
    git:
      checkout === null
        ? null
        : {
            branch: checkout.branch,
            headSha: root.headSha,
            upstream: checkout.upstream,
            ahead: root.ahead,
            behind: root.behind,
            dirty: root.dirty,
            commitsAheadOfBase: root.commitsAheadOfBase,
          },
    actions: { busy: false, repos: actions },
    refreshedAt: result.refreshedAt,
  };
}

/**
 * One repository's web core ids, as a refresh listed them under its panel
 * `repoId`: what create and merge name it by. Never built here (D4a).
 */
export interface CloudPullRequestWebCoreRow {
  readonly repoId: string;
  /** What the panel shows for it. */
  readonly repoName: string;
  readonly repositoryId: string;
  readonly pullRequest: {
    readonly id: string;
    readonly number: number;
    readonly revision: number;
  } | null;
}

export interface CloudPullRequestWebCoreRefresh {
  readonly view: CloudPullRequestViewResponse;
  /** The root first, as the view's action rows. */
  readonly rows: readonly CloudPullRequestWebCoreRow[];
}

/**
 * The panel's whole-worktree refresh over `core.pullRequest.refresh`,
 * answering the body `pr/refresh` answers for `{}` and the ids it listed; a
 * refusal is the route's `CloudPullRequestRequestError`, and an answer
 * without revision 2 output an unreadable one.
 */
export async function refreshCloudPullRequestOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
): Promise<CloudPullRequestWebCoreRefresh> {
  const reply = await connection.invoker.request('core.pullRequest.refresh', {
    scope: { workspaceId: scope.workspaceId, worktreeId: scope.worktreeId },
  });
  if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
  const result = CorePullRequestRefreshResultSchema.safeParse(reply.value);
  const parsed = viewSchema.safeParse(
    result.success ? routeBody(result.data, scope.worktreeId) : null,
  );
  if (!result.success || !parsed.success)
    throw new CloudPullRequestRequestError(null, null);
  return {
    view: parsed.data,
    // routeBody refused any row without a repoId.
    rows: result.data.repositories.flatMap((row) =>
      row.repoId === undefined
        ? []
        : [
            {
              repoId: row.repoId,
              repoName: row.repoName,
              repositoryId: row.repositoryId,
              pullRequest:
                row.pullRequestId === null || row.pullRequest === null
                  ? null
                  : {
                      id: row.pullRequestId,
                      number: row.pullRequest.number,
                      revision: row.pullRequest.revision,
                    },
            },
          ],
    ),
  };
}

/**
 * The panel's Create PR (`pr/create`'s body) or Merge (`pr/action`'s merge
 * body) over `core.pullRequest.create` / `merge`, with a fresh key, on the
 * repository `row` a refresh over the web core listed. Answers the refresh
 * that follows, as the routes answer their refresh view; null when that
 * read fails, since the change happened. A refusal is the route's error.
 */
export async function changeCloudPullRequestOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
  row: CloudPullRequestWebCoreRow,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestWebCoreRefresh | null> {
  // A merge is fenced by GitHub's last update, which a comment moves; the
  // route checks only the head SHA and branches the user saw. So read the
  // current revision just before it, and let those pins decide.
  const pull =
    body.action === 'merge'
      ? ((
          await refreshCloudPullRequestOverWebCore(connection, scope)
        ).rows.find((current) => current.repoId === row.repoId)?.pullRequest ??
        null)
      : row.pullRequest;
  // The pull request the user saw is no longer the branch's: moved state.
  if (
    body.action === 'merge' &&
    (pull === null || pull.number !== body.expectedPrNumber)
  )
    throw new CloudPullRequestRequestError('stale-state', null);
  const reply =
    body.action === 'merge' && pull !== null
      ? await connection.invoker.request(
          'core.pullRequest.merge',
          keyedParams({
            pullRequestId: pull.id,
            expectedRevision: pull.revision,
            expectedHeadSha: body.expectedHeadSha,
            expectedBaseBranch: body.expectedBaseBranch,
            expectedHeadBranch: body.expectedHeadBranch,
          }),
        )
      : await connection.invoker.request(
          'core.pullRequest.create',
          // No title or body: the operation generates both, as the route does.
          keyedParams({
            integrationId: GITHUB_INTEGRATION_ID,
            repositoryId: row.repositoryId,
            baseBranch: body.expectedBaseBranch,
            headBranch: body.expectedHeadBranch,
            expectedHeadSha: body.expectedHeadSha,
            draft: false,
          }),
        );
  // GitHub took the change but it could not be read back: done, as the
  // routes answer a merge whose view could not be read.
  if (
    !reply.ok &&
    reply.error.code !== 'core.pullRequest.projectionUnavailable'
  )
    // A merge's own notFound: the pull request left the checkout's branch.
    throw body.action === 'merge' &&
      reply.error.code === 'core.pullRequest.notFound' &&
      reply.error.details === undefined
      ? new CloudPullRequestRequestError('stale-state', null)
      : cloudPullRequestErrorFromWebCore(reply.error);
  return refreshCloudPullRequestOverWebCore(connection, scope).catch(
    (): null => null,
  );
}

/**
 * The panel's Push or Pull (`git/push` or `git/pull`'s body) over
 * `worker.git.push` or `pull`, answering as the route does: a step still
 * running is `pending` with its operation, which a resend naming it reads
 * with `core.operation.get`; a settled one answers the refresh after it
 * (null when that read fails, since Git ran). A refusal is the route's error.
 */
export async function gitActionOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
  route: 'git/push' | 'git/pull',
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestActionResponse> {
  const running = (operationId: string): CloudPullRequestActionResponse => ({
    pending: true,
    operationId,
    view: null,
  });
  const settled = async (): Promise<CloudPullRequestActionResponse> => ({
    pending: false,
    view: await refreshCloudPullRequestOverWebCore(connection, scope).then(
      ({ view }) => view,
      (): null => null,
    ),
  });
  const unreadable = new CloudPullRequestRequestError(null, null);
  if (typeof body.operationId === 'string')
    return (await operationCompleted(connection, body.operationId))
      ? settled()
      : running(body.operationId);
  const checkout = {
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    ...(body.repoId === undefined ? {} : { repoId: body.repoId }),
  };
  if (route === 'git/push') {
    const reply = await connection.invoker.request('worker.git.push', {
      scope: checkout,
      remote: 'origin',
      branch: body.expectedBranch,
      expectedLocalHeadSha: body.expectedHeadSha,
      setUpstream: true,
      // The click's key: a resend after a lost answer is the same push.
      _meta: { idempotencyKey: body.idempotencyKey },
    });
    if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
    const handle = WorkerGitOperationHandleSchema.safeParse(reply.value);
    if (!handle.success) throw unreadable;
    return handle.data.status === 'completed'
      ? settled()
      : running(handle.data.operationId);
  }
  const reply = await connection.invoker.request('worker.git.pull', {
    scope: checkout,
    branch: body.expectedBranch,
    strategy: 'fast-forward',
    expected: { branch: body.expectedBranch },
    expectedHeadSha: body.expectedHeadSha,
  });
  if (!reply.ok) {
    const operationId = stillRunning(reply.error);
    if (operationId !== undefined) return running(operationId);
    throw cloudPullRequestErrorFromWebCore(reply.error);
  }
  const pulled = WorkerGitPullResultSchema.safeParse(reply.value);
  if (!pulled.success) throw unreadable;
  // The route answers a pull Git cannot finish cleanly as moved state.
  if (pulled.data.outcome === 'conflict')
    throw new CloudPullRequestRequestError('stale-state', null);
  return settled();
}

/**
 * Reads a Git step the web core runs: true once it completed, false while it
 * runs; a cancelled or failed one is the route's error.
 */
async function operationCompleted(
  connection: WebCoreConnection,
  operationId: string,
): Promise<boolean> {
  const reply = await connection.invoker.request('core.operation.get', {
    operationId,
  });
  if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
  const read = CoreOperationGetResultSchema.safeParse(reply.value);
  if (!read.success) throw new CloudPullRequestRequestError(null, null);
  const { status, error } = read.data.operation;
  if (status === 'completed') return true;
  if (status === 'cancelled')
    throw new CloudPullRequestRequestError('cancelled', null);
  if (status === 'failed')
    throw error === null
      ? new CloudPullRequestRequestError(null, null)
      : cloudPullRequestErrorFromWebCore(error);
  return false;
}

/** Unkeyed, a pull or fetch Core still runs is refused, naming its operation. */
function stillRunning(error: CanopyErrorPayload): string | undefined {
  const { details } = error;
  const operationId =
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'still_running'
      ? Reflect.get(details, 'operationId')
      : undefined;
  return typeof operationId === 'string' ? operationId : undefined;
}

/**
 * The panel's Align base (`pr/action`'s `update_base_branch` body) over
 * `worker.git.fetch`, then `core.pullRequest.alignBase` on the repository
 * `row` a refresh listed, answering as the route does: a fetch still running
 * is `pending` with its operation, which a resend naming it reads with
 * `core.operation.get`; once fetched, the alignment answers the worktree it
 * refreshed (null when that read failed, since the base was recorded). A
 * refusal is the route's error: a pull request that moved is moved state.
 */
export async function alignBaseOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
  row: CloudPullRequestWebCoreRow,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestActionResponse> {
  const running = (operationId: string): CloudPullRequestActionResponse => ({
    pending: true,
    operationId,
    view: null,
  });
  if (typeof body.operationId === 'string') {
    if (!(await operationCompleted(connection, body.operationId)))
      return running(body.operationId);
  } else {
    const fetched = await connection.invoker.request('worker.git.fetch', {
      scope: {
        workspaceId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        ...(body.repoId === undefined ? {} : { repoId: body.repoId }),
      },
      prune: false,
    });
    if (!fetched.ok) {
      const operationId = stillRunning(fetched.error);
      if (operationId !== undefined) return running(operationId);
      throw cloudPullRequestErrorFromWebCore(fetched.error);
    }
  }
  const reply = await connection.invoker.request('core.pullRequest.alignBase', {
    repositoryId: row.repositoryId,
    expectedPrNumber: body.expectedPrNumber,
    baseBranch: body.baseBranch,
    // The click's key: a resend after a lost answer is the same alignment.
    _meta: { idempotencyKey: body.idempotencyKey },
  });
  if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
  const aligned = CorePullRequestAlignBaseResultSchema.safeParse(reply.value);
  if (!aligned.success) throw new CloudPullRequestRequestError(null, null);
  const view =
    aligned.data.refresh === null
      ? null
      : viewSchema.safeParse(routeBody(aligned.data.refresh, scope.worktreeId));
  return { pending: false, view: view?.success === true ? view.data : null };
}

/**
 * Cancels a push or pull the web core runs (the header's ✕), as `git/cancel`
 * does: the step then settles as cancelled, or as its result when it
 * finished first.
 */
export async function cancelCloudGitOverWebCore(
  connection: WebCoreConnection,
  operationId: string,
): Promise<void> {
  const reply = await connection.invoker.request('core.operation.cancel', {
    operationId,
    reason: 'The user cancelled the Git action.',
  });
  if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
}

type ChainStep = Exclude<CloudPullRequestActionStep, 'create'>;
type ActionRow = RemoteControlWorktreePrActionsState['repos'][number];

/** A step still running, or the head it left (and whether changes remain). */
type StepOutcome =
  | { readonly running: string }
  | { readonly left: string; readonly dirty?: boolean };

const NOTHING_TO_COMMIT = 'worker.git.commit.nothingToCommit';

/**
 * The panel's Commit, Commit & Push, Pull, Commit & Push and Create PR
 * (`pr/action`'s `commit` and `create_auto` bodies) over `worker.git.pull`,
 * `commit` and `push`, then `core.pullRequest.create`, answering as the route
 * does: each call runs one step, pinned to the head the step before it left,
 * and answers `pending` at the boundary before the next (with the head it
 * starts from) or with the operation of a step still running, which a resend
 * naming it follows with `core.operation.get`; the browser checks for a
 * cancel between any two. A settled chain answers the refresh after it (null
 * when that read fails, since Git ran). A refusal is the route's error.
 *
 * Unlike the route, the steps Create PR runs are decided from a refresh,
 * never waking the sandbox, and the head a pull left is read by a refresh.
 */
export async function chainCloudPullRequestOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestActionResponse> {
  const request = connection.invoker.request.bind(connection.invoker);
  const unreadable = (): CloudPullRequestRequestError =>
    new CloudPullRequestRequestError(null, null);
  const notReady = (): CloudPullRequestRequestError =>
    new CloudPullRequestRequestError('repository-not-ready', null);
  const create = body.action === 'create_auto';
  const branch = create ? body.expectedHeadBranch : body.expectedBranch;
  const checkout = {
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    ...(body.repoId === undefined ? {} : { repoId: body.repoId }),
  };
  const fresh = async (): Promise<{
    readonly view: CloudPullRequestViewResponse;
    readonly row: ActionRow;
    readonly root: boolean;
  }> => {
    const { view } = await refreshCloudPullRequestOverWebCore(
      connection,
      scope,
    );
    const repos = view.actions?.repos ?? [];
    const index =
      body.repoId === undefined
        ? 0
        : repos.findIndex((each) => each.repoId === body.repoId);
    const row = repos[index];
    // A repository whose read was refused has no head to pin to.
    if (row === undefined || typeof row.headSha !== 'string') throw notReady();
    return { view, row, root: index === 0 };
  };
  /** Where a finished step left the checkout. */
  const left = async (
    step: ChainStep,
    pinned: string,
    result: unknown,
  ): Promise<StepOutcome> => {
    if (step === 'push') return { left: pinned };
    const committed = WorkerGitCommitResultSchema.safeParse(result);
    if (step === 'commit' && committed.data?.headSha !== undefined)
      return { left: committed.data.headSha };
    const { row } = await fresh();
    return { left: row.headSha ?? pinned, dirty: row.dirty === true };
  };
  const run = async (
    step: ChainStep,
    pinned: string,
    operationId: unknown,
  ): Promise<StepOutcome> => {
    if (typeof operationId === 'string') {
      const reply = await request('core.operation.get', { operationId });
      if (!reply.ok) throw cloudPullRequestErrorFromWebCore(reply.error);
      const read = CoreOperationGetResultSchema.safeParse(reply.value);
      if (!read.success) throw unreadable();
      const { status, error, outcome } = read.data.operation;
      if (status === 'completed') return left(step, pinned, outcome);
      if (status === 'cancelled')
        throw new CloudPullRequestRequestError('cancelled', null);
      if (status !== 'failed') return { running: operationId };
      // The route's chain: nothing left to commit is everything committed.
      if (error?.code === NOTHING_TO_COMMIT) return { left: pinned };
      throw error === null
        ? unreadable()
        : cloudPullRequestErrorFromWebCore(error);
    }
    if (step === 'pull') {
      const reply = await request('worker.git.pull', {
        scope: checkout,
        branch,
        strategy: 'fast-forward',
        expected: { branch },
        expectedHeadSha: pinned,
      });
      if (!reply.ok) {
        const { details } = reply.error;
        const running =
          typeof details === 'object' &&
          details !== null &&
          Reflect.get(details, 'reason') === 'still_running'
            ? Reflect.get(details, 'operationId')
            : undefined;
        if (typeof running === 'string') return { running };
        throw cloudPullRequestErrorFromWebCore(reply.error);
      }
      const pulled = WorkerGitPullResultSchema.safeParse(reply.value);
      if (!pulled.success) throw unreadable();
      if (pulled.data.outcome === 'conflict')
        throw new CloudPullRequestRequestError('stale-state', null);
      return left(step, pinned, null);
    }
    // The click's key for each keyed step: a resend after a lost answer is
    // the same commit or push, and each operation keeps its own keys.
    const reply = await request(
      `worker.git.${step}`,
      step === 'commit'
        ? {
            scope: checkout,
            expectedHeadSha: pinned,
            // Core refuses a same-head switch to another branch, as the route.
            expected: { branch },
            // Absent, the web core writes the message (CAN-6115).
            ...(body.message === undefined ? {} : { message: body.message }),
            _meta: { idempotencyKey: body.idempotencyKey },
          }
        : {
            scope: checkout,
            remote: 'origin',
            branch,
            expectedLocalHeadSha: pinned,
            setUpstream: true,
            _meta: { idempotencyKey: body.idempotencyKey },
          },
    );
    if (!reply.ok) {
      if (step === 'commit' && reply.error.code === NOTHING_TO_COMMIT)
        return { left: pinned };
      throw cloudPullRequestErrorFromWebCore(reply.error);
    }
    // A push's handle is a commit's without the head.
    const handle = WorkerGitCommitResultSchema.safeParse(reply.value);
    if (!handle.success) throw unreadable();
    return handle.data.status === 'completed'
      ? left(step, pinned, handle.data)
      : { running: handle.data.operationId };
  };

  const head =
    typeof body.expectedHeadSha === 'string' ? body.expectedHeadSha : null;
  if (head === null) throw notReady();
  const named = body.operationStep;
  // As the route: an operation is followed only at the step it ran.
  if (named === undefined && body.operationId !== undefined)
    throw new CloudPullRequestRequestError('invalid-request', null);
  const boundary = (
    next: CloudPullRequestActionStep,
    at: string,
  ): CloudPullRequestActionResponse => ({
    pending: true,
    operationId: null,
    step: next,
    headSha: at,
    view: null,
  });
  if (create && named === 'create') {
    // The create names the repository by the ids a refresh lists.
    const { rows } = await refreshCloudPullRequestOverWebCore(
      connection,
      scope,
    );
    const row =
      body.repoId === undefined
        ? rows[0]
        : rows.find((each) => each.repoId === body.repoId);
    if (row === undefined) throw notReady();
    const done = await changeCloudPullRequestOverWebCore(
      connection,
      scope,
      row,
      {
        expectedBaseBranch: body.expectedBaseBranch,
        expectedHeadBranch: body.expectedHeadBranch,
        expectedHeadSha: head,
      },
    );
    return { pending: false, view: done?.view ?? null };
  }
  let steps: readonly ChainStep[];
  if (!create) {
    steps = [
      ...(body.pullFirst === true ? (['pull'] as const) : []),
      'commit',
      ...(body.push === true ? (['push'] as const) : []),
    ];
  } else if (named === undefined) {
    steps = await createSteps(fresh, body);
  } else {
    // A resend carries on from the step it names, as the route's does.
    steps =
      named === 'commit'
        ? ['commit', 'push']
        : named === 'pull' || named === 'push'
          ? [named]
          : [];
  }
  const current =
    named === undefined ? steps[0] : steps.find((each) => each === named);
  if (current === undefined) {
    if (named !== undefined)
      throw new CloudPullRequestRequestError('invalid-request', null);
    // No Git to run: the create is a step of its own, which a cancel stops.
    return boundary('create', head);
  }
  const outcome = await run(current, head, body.operationId);
  if ('running' in outcome)
    return {
      pending: true,
      operationId: outcome.running,
      step: current,
      // The head the running step is pinned to, for the resend to carry.
      headSha: head,
      view: null,
    };
  const next = steps[steps.indexOf(current) + 1];
  if (next !== undefined) return boundary(next, outcome.left);
  if (create)
    // After a pull it followed, the worktree as the pull left it decides.
    return named === 'pull'
      ? boundary(outcome.dirty === true ? 'commit' : 'push', outcome.left)
      : boundary('create', outcome.left);
  return {
    pending: false,
    view: await refreshCloudPullRequestOverWebCore(connection, scope).then(
      ({ view }) => view,
      (): null => null,
    ),
  };
}

/**
 * Create PR's git steps, decided from a refresh with the route's refusals:
 * a moved base, the base branch itself, a detached checkout, or a checkout
 * on another branch, before any Git runs.
 */
async function createSteps(
  fresh: () => Promise<{
    readonly view: CloudPullRequestViewResponse;
    readonly row: ActionRow;
    readonly root: boolean;
  }>,
  body: Readonly<Record<string, unknown>>,
): Promise<readonly ChainStep[]> {
  const refuse = (code: CloudPullRequestErrorCode): never => {
    throw new CloudPullRequestRequestError(code, null);
  };
  const { view, row, root } = await fresh();
  const base = row.baseBranch;
  if (body.expectedBaseBranch !== base) refuse('stale-state');
  if (body.expectedHeadBranch === base) refuse('base-branch');
  // The root's checkout as sampled without waking; a child's as its row says.
  const checkedOut =
    root && view.git !== null ? view.git.branch : row.headBranch;
  if (checkedOut === null) refuse('detached-head');
  if (checkedOut === base) refuse('base-branch');
  if (checkedOut !== body.expectedHeadBranch) refuse('stale-state');
  // Behind its upstream, it pulls first, as the route does.
  if ((row.behind ?? 0) > 0)
    return row.dirty === true ? ['pull', 'commit', 'push'] : ['pull', 'push'];
  if (row.dirty === true) return ['commit', 'push'];
  // shortcut: "GitHub has the head" is read as an upstream with nothing
  // ahead, not GitHub's branch head as the route reads it.
  return row.published === true && row.ahead === 0 ? [] : ['push'];
}
