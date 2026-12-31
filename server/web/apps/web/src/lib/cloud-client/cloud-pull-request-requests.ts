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
  readonly commitsAheadOfBase?: boolean | null;
}

export interface CloudPullRequestViewResponse {
  readonly status: RemoteControlPrStatus | null;
  readonly git: CloudPullRequestGitStateView | null;
  readonly actions?: RemoteControlWorktreePrActionsState;
  readonly refreshedAt: string;
}

export type CloudPullRequestActionRoute = 'pr/action' | 'git/push' | 'git/pull';

export type CloudPullRequestActionStep = 'pull' | 'commit' | 'push' | 'create';

export interface CloudPullRequestActionResponse {
  readonly pending: boolean;
  readonly operationId?: string | null;
  readonly step?: CloudPullRequestActionStep;
  readonly headSha?: string;
  readonly view: CloudPullRequestViewResponse | null;
}

export interface CloudPullRequestCreateInput {
  readonly expectedBaseBranch: string;
}

export interface CloudPullRequestPort {
  refresh(chatExternalId: string, worktreeLocalId: string): Promise<void>;
  create(
    chatExternalId: string,
    worktreeLocalId: string,
    input: CloudPullRequestCreateInput,
  ): Promise<void>;
  action(
    chatExternalId: string,
    worktreeLocalId: string,
    payload: RemoteControlPrActionPayload,
  ): Promise<void>;
}

const GENERIC_FAILURE = "Couldn't update the pull request. Try again.";

export class CloudPullRequestRequestError extends Error {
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

const statusSchema = z
  .object({ worktreeLocalId: z.string() })
  .passthrough()
  .transform((value): RemoteControlPrStatus => value);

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

export function requestCloudPullRequestAction(
  chatExternalId: string,
  route: CloudPullRequestActionRoute,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestActionResponse> {
  return post(chatExternalId, route, body, actionResponseSchema);
}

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

export interface CloudPullRequestRefreshScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

const MOVED_STATE_CODES: ReadonlySet<string> = new Set([
  'core.pullRequest.create.baseRejected',
  'core.pullRequest.create.invalidBranch',
  'core.pullRequest.merge.headMismatch',
  'core.pullRequest.merge.revisionConflict',
  'worker.git.commit.headChanged',
  'worker.git.pull.headChanged',
  'worker.git.push.headChanged',
]);

export function cloudPullRequestErrorFromWebCore(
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

function routeBody(
  result: CorePullRequestRefreshResult,
  worktreeLocalId: string,
): unknown {
  const { checkout, repositories } = result;
  const [root] = repositories;
  const actions = repositories.flatMap((row) =>
    row.repoId === undefined ? [] : [actionRow(row, row.repoId)],
  );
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

export interface CloudPullRequestWebCoreRow {
  readonly repoId: string;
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
  readonly rows: readonly CloudPullRequestWebCoreRow[];
}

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

export async function changeCloudPullRequestOverWebCore(
  connection: WebCoreConnection,
  scope: CloudPullRequestRefreshScope,
  row: CloudPullRequestWebCoreRow,
  body: Readonly<Record<string, unknown>>,
): Promise<CloudPullRequestWebCoreRefresh | null> {
  const pull =
    body.action === 'merge'
      ? ((
          await refreshCloudPullRequestOverWebCore(connection, scope)
        ).rows.find((current) => current.repoId === row.repoId)?.pullRequest ??
        null)
      : row.pullRequest;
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
          keyedParams({
            integrationId: GITHUB_INTEGRATION_ID,
            repositoryId: row.repositoryId,
            baseBranch: body.expectedBaseBranch,
            headBranch: body.expectedHeadBranch,
            expectedHeadSha: body.expectedHeadSha,
            draft: false,
          }),
        );
  if (
    !reply.ok &&
    reply.error.code !== 'core.pullRequest.projectionUnavailable'
  )
    throw body.action === 'merge' &&
      reply.error.code === 'core.pullRequest.notFound' &&
      reply.error.details === undefined
      ? new CloudPullRequestRequestError('stale-state', null)
      : cloudPullRequestErrorFromWebCore(reply.error);
  return refreshCloudPullRequestOverWebCore(connection, scope).catch(
    (): null => null,
  );
}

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
  if (pulled.data.outcome === 'conflict')
    throw new CloudPullRequestRequestError('stale-state', null);
  return settled();
}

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

type StepOutcome =
  | { readonly running: string }
  | { readonly left: string; readonly dirty?: boolean };

const NOTHING_TO_COMMIT = 'worker.git.commit.nothingToCommit';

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
    if (row === undefined || typeof row.headSha !== 'string') throw notReady();
    return { view, row, root: index === 0 };
  };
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
    const reply = await request(
      `worker.git.${step}`,
      step === 'commit'
        ? {
            scope: checkout,
            expectedHeadSha: pinned,
            expected: { branch },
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
    return boundary('create', head);
  }
  const outcome = await run(current, head, body.operationId);
  if ('running' in outcome)
    return {
      pending: true,
      operationId: outcome.running,
      step: current,
      headSha: head,
      view: null,
    };
  const next = steps[steps.indexOf(current) + 1];
  if (next !== undefined) return boundary(next, outcome.left);
  if (create)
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
  const checkedOut =
    root && view.git !== null ? view.git.branch : row.headBranch;
  if (checkedOut === null) refuse('detached-head');
  if (checkedOut === base) refuse('base-branch');
  if (checkedOut !== body.expectedHeadBranch) refuse('stale-state');
  if ((row.behind ?? 0) > 0)
    return row.dirty === true ? ['pull', 'commit', 'push'] : ['pull', 'push'];
  if (row.dirty === true) return ['commit', 'push'];
  return row.published === true && row.ahead === 0 ? [] : ['push'];
}
