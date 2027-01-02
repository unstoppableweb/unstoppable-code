import {
  CanopyClientError,
  type CanopyClientQueryOptions,
  type CanopyEffectiveManifest,
} from '@canopy/core-client';
import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyHandlerContext,
  type CanopyQueryOptions,
} from '@canopy/core-runtime';
import type { CanopyRuntimeIdentity } from '@canopy/core-client';
import {
  isGitDefaultBranchHintFresh,
  parseRemoteDefaultBranch,
  type GitChangeSetSample,
  type GitReadOutcome,
} from '@canopy/core-runtime/node/git';
import {
  WORKER_GIT_BRANCH_LIST_ERROR_CODES,
  WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION,
  WORKER_GIT_DIFF_ERROR_CODES,
  WORKER_GIT_DIFF_READS_REVISION,
  WORKER_GIT_EXECUTABLE_ERROR_CODES,
  WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
  WORKER_GIT_FACT_ERROR_CODES,
  WORKER_GIT_REMOTE_GET_ERROR_CODES,
  WORKER_GIT_WORKTREE_HEALTH_ERROR_CODES,
  WorkerGitBranchListResultSchema,
  WorkerGitDiffGetResultSchema,
  WorkerGitExecutableGetResultSchema,
  WorkerGitMergeBaseGetResultSchema,
  WorkerGitBranchPublicationGetResultSchema,
  WorkerGitRemoteGetResultSchema,
  WorkerGitWorktreeHealthGetResultSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorKind,
  type WorkerGitBranchListParams,
  type WorkerGitBranchListResult,
  type WorkerGitDiffGetParams,
  type WorkerGitDiffRead,
  type WorkerGitDiffReads,
  type WorkerGitExecutableGetParams,
  type WorkerGitExecutableGetResult,
  type WorkerGitFactScope,
  type WorkerGitMergeBaseGetParams,
  type WorkerGitMergeBaseGetResult,
  type WorkerGitBranchPublicationGetParams,
  type WorkerGitBranchPublicationGetResult,
  type WorkerGitRemoteGetParams,
  type WorkerGitRemoteGetResult,
  type WorkerGitWorktreeHealthGetParams,
  type WorkerGitWorktreeHealthGetResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import { assertWorkingDirectoryAvailable } from '@canopy/desktop-shared/node/lib/working-directory';
import { estimateUntrackedChanges } from '../lib/untracked-line-estimate';
import { readDefaultBranchHint } from '../lib/git-default-branch';
import { resolveDiffRepository } from './worker-git-adapter';
import { isElectronDaemonRefusal } from './electron-daemon-connection';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  DaemonGitEnvironmentError,
  daemonGitRequestExecution,
} from './daemon-git-environment';
import {
  evaluateReadRoute,
  isLocalWindowCaller,
  READ_ROUTE_PREREQUISITES,
  READ_ROUTE_TABLE,
  resolveReadRoutePlatform,
  type ReadRouteInput,
  type ReadRouteLookups,
  type ReadRoutePlatform,
  type ReadRouteTarget,
} from './daemon-read-route-guard';
import type {
  ElectronDaemonCallerLifetime,
  CallerLifetimeSender,
} from './electron-daemon-caller-lifetime';

export interface DaemonGitQueryClient {
  readonly signal: AbortSignal;
  readonly manifest?: Pick<CanopyEffectiveManifest, 'schemaRevisions'>;
  readonly identity?: Pick<
    CanopyRuntimeIdentity,
    'runtimeId' | 'daemonEpoch' | 'buildVersion'
  >;
  query(
    name:
      | 'worker.git.branch.list'
      | 'worker.git.worktree.health.get'
      | 'worker.git.diff.get'
      | 'worker.git.mergeBase.get'
      | 'worker.git.branch.publication.get'
      | 'worker.git.remote.get'
      | 'worker.git.executable.get',
    params:
      | WorkerGitBranchListParams
      | WorkerGitWorktreeHealthGetParams
      | WorkerGitDiffGetParams
      | WorkerGitMergeBaseGetParams
      | WorkerGitBranchPublicationGetParams
      | WorkerGitRemoteGetParams
      | WorkerGitExecutableGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<unknown>;
}

export type DaemonGitRouteOperation =
  | 'git.branch.list'
  | 'git.worktree.health.get'
  | 'git.diff.get'
  | 'git.mergeBase.get'
  | 'git.branch.publication.get'
  | 'git.remote.get'
  | 'git.executable.get';

export type DaemonChangeSetParams = Omit<
  WorkerGitDiffGetParams,
  'revision' | 'paths' | 'contextLines'
> & { readonly base: string };

export interface DaemonGitRouteRequest {
  readonly sender: CallerLifetimeSender & { readonly id: number };
  readonly owner?: AbortSignal;
}

export interface DaemonGitRouteOptions {
  readonly lifetime: ElectronDaemonCallerLifetime;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{ readonly client: DaemonGitQueryClient }>;
  };
  readonly hostContext: () => Promise<{ readonly authorityId: string }>;
  readonly workspaceType: (workspaceId: string) => WorkspaceType | null;
  readonly resolveWorktreeTargetIds: ReadRouteLookups['resolveWorktreeTargetIds'];
  readonly platform?: ReadRoutePlatform | null;
  readonly repositoryPath: (
    params: WorkerGitBranchListParams,
  ) => Promise<string | null>;
  readonly workspaceManifestReadable?: (
    workspaceId: string,
  ) => Promise<boolean>;
  readonly diffScopeAdmitted: (
    params: DaemonChangeSetParams,
    repoPath: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
}

export interface DaemonGitRoute {
  branchList(
    params: WorkerGitBranchListParams,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitBranchListResult>,
  ): Promise<WorkerGitBranchListResult>;
  worktreeHealth(
    params: WorkerGitWorktreeHealthGetParams,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitWorktreeHealthGetResult>,
    settle?: (result: WorkerGitWorktreeHealthGetResult) => Promise<void>,
  ): Promise<WorkerGitWorktreeHealthGetResult>;
  changeSet(
    params: DaemonChangeSetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: (signal?: AbortSignal) => Promise<GitChangeSetSample | null>,
  ): Promise<GitChangeSetSample | null>;
  remoteGet<T>(
    params: WorkerGitRemoteGetParams,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<T>,
  ): Promise<WorkerGitRemoteGetResult | T>;
  mergeBase(
    params: WorkerGitMergeBaseGetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitMergeBaseGetResult>,
  ): Promise<WorkerGitMergeBaseGetResult>;
  branchPublication(
    params: WorkerGitBranchPublicationGetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitBranchPublicationGetResult>,
  ): Promise<WorkerGitBranchPublicationGetResult>;
  executable<T>(
    params: { readonly recheck: boolean },
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<T>,
  ): Promise<WorkerGitExecutableGetResult | T>;
  ownerFor(sender: DaemonGitRouteRequest['sender']): AbortSignal;
  dispose(): void;
}

const EXCLUDED_WORKSPACES = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);
const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
]);

export const DAEMON_GIT_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitRouteOperation>>
> = {
  darwin: new Set([
    'git.branch.list',
    'git.worktree.health.get',
    'git.diff.get',
    'git.remote.get',
    'git.mergeBase.get',
    'git.branch.publication.get',
    'git.executable.get',
  ]),
  win32: new Set([
    'git.branch.list',
    'git.worktree.health.get',
    'git.diff.get',
    'git.remote.get',
    'git.mergeBase.get',
    'git.branch.publication.get',
    'git.executable.get',
  ]),
  linux: new Set([
    'git.branch.list',
    'git.worktree.health.get',
    'git.diff.get',
    'git.remote.get',
    'git.mergeBase.get',
    'git.branch.publication.get',
    'git.executable.get',
  ]),
};
const BRANCH_LIST = "Couldn't list branches.";
const WORKTREE_HEALTH = "Couldn't check the worktree.";
export const CHANGED_FILES = "Couldn't list changed files.";
const REMOTE = "Couldn't read the repository's remote.";
const MERGE_BASE = "Couldn't compare the branch with its base.";
const PUBLICATION = "Couldn't check whether the branch is published.";
const EXECUTABLE = "Couldn't check for Git.";

function failure(kind: CanopyErrorKind, message: string): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

export function daemonGitUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.git.daemonUnavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
    details: { effects: 'none' },
  });
}

export class BranchListRevisionMismatch extends CanopyOperationError {}

export function branchListUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: "Couldn't list branches. The background service is unavailable.",
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

function typedFailure(
  error: unknown,
  codes: readonly string[],
  action: string,
): CanopyOperationError {
  if (error instanceof DaemonGitEnvironmentError)
    return classifyError(
      failure('internal', action),
      DaemonGitEnvironmentError.appErrorCode,
    );
  if (!(
    error instanceof CanopyClientError || error instanceof CanopyOperationError
  ))
    return failure('internal', action);
  const { code, ...payload } = error.payload;
  return new CanopyOperationError({
    ...payload,
    ...(codes.some((declared) => declared === code) && { code }),
    retry:
      payload.retry.kind === 'after_refresh'
        ? payload.retry
        : { kind: 'never' },
  });
}

export function untilAborted<T>(
  read: Promise<T>,
  signal: AbortSignal,
  action: string,
): Promise<T> {
  if (signal.aborted) {
    void read.catch(() => undefined);
    return Promise.reject(
      failure('cancelled', `${action} The request was cancelled.`),
    );
  }
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort);
      reject(failure('cancelled', `${action} The request was cancelled.`));
    };
    signal.addEventListener('abort', abort, { once: true });
    void read
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

function readOutcome(read: WorkerGitDiffRead): GitReadOutcome {
  return read.ok && read.overCap !== true
    ? { ok: true, stdout: read.fields.map((field) => `${field}\0`).join('') }
    : { ok: false, error: read };
}

function rangeOf({
  base,
  head,
}: DaemonChangeSetParams): GitChangeSetSample['range'] {
  return head === 'WORKTREE'
    ? { kind: 'worktree', base }
    : { kind: 'objects', base, head };
}

function failedSample(
  params: DaemonChangeSetParams,
  error: unknown,
): GitChangeSetSample {
  const failed: GitReadOutcome = { ok: false, error };
  const worktree = params.head === 'WORKTREE';
  return {
    range: rangeOf(params),
    nameStatus: failed,
    numstat: failed,
    untracked: worktree ? failed : null,
    unmerged: worktree ? failed : null,
    untrackedEstimates: [],
  };
}

async function changeSetSample(
  params: DaemonChangeSetParams,
  repoPath: string,
  reads: WorkerGitDiffReads,
): Promise<GitChangeSetSample> {
  const estimated = reads.untrackedEstimates;
  const listed =
    reads.untracked?.ok === true && reads.untracked.overCap !== true
      ? reads.untracked.fields.slice(0, estimated.length)
      : null;
  return {
    range: rangeOf(params),
    nameStatus: readOutcome(reads.nameStatus),
    numstat: readOutcome(reads.numstat),
    untracked: reads.untracked && readOutcome(reads.untracked),
    unmerged: reads.unmerged && readOutcome(reads.unmerged),
    untrackedEstimates:
      listed !== null && estimated.some(({ confined }) => confined === true)
        ? await estimateUntrackedChanges(repoPath, listed)
        : estimated.map(({ insertions, binary }) => ({ insertions, binary })),
  };
}

const QUERY_DEADLINE_MS = 60_000;

export function createDaemonGitRoute(
  options: DaemonGitRouteOptions,
): DaemonGitRoute {
  const platform =
    options.platform === undefined
      ? resolveReadRoutePlatform()
      : options.platform;
  const lifetime = new AbortController();
  const assertServing = (operation: DaemonGitRouteOperation): void => {
    if (
      lifetime.signal.aborted ||
      (platform !== null &&
        !DAEMON_GIT_PRODUCTION_SELECTION[platform].has(operation))
    )
      throw daemonGitUnavailable();
  };
  const routeTarget = (
    operation: DaemonGitRouteOperation,
    scope: ReadRouteInput['scope'],
    context: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
  ): ReadRouteTarget | null => {
    const target = evaluateReadRoute({
      operation,
      platform,
      caller: context.caller,
      senderId: request.sender.id,
      scope,
      lookups: {
        workspaceType: options.workspaceType,
        resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
        excludedWorkspaceIds: EXCLUDED_WORKSPACES,
        routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
      },
    });
    if (target !== null) assertServing(operation);
    return target;
  };
  async function factRead<R>(
    operation: 'git.mergeBase.get' | 'git.branch.publication.get',
    action: string,
    scope: WorkerGitFactScope,
    repoPath: string,
    context: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<R>,
    send: (
      client: DaemonGitQueryClient,
      scope: WorkerGitFactScope & { readonly authorityId: string },
      queryOptions: CanopyClientQueryOptions,
    ) => Promise<unknown>,
    parse: (result: unknown) => R | null,
  ): Promise<R> {
    const target = routeTarget(operation, scope, context, request);
    const { diffScopeAdmitted } = options;
    if (target?.shape !== 'repository' || target.worktreeId === undefined)
      return direct();
    const routedScope = {
      workspaceId: target.workspaceId,
      worktreeId: target.worktreeId,
      repoId: target.repoId ?? WORKSPACE_ROOT_REPO_ID,
    };
    const deadlineAt = new Date(Date.now() + QUERY_DEADLINE_MS).toISOString();
    const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
    const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
    const signal = AbortSignal.any([
      owner,
      lifetime.signal,
      deadline,
      ...(context.signal ? [context.signal] : []),
    ]);
    const checkout: DaemonChangeSetParams = {
      scope: { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
      repoId: routedScope.repoId,
      base: 'HEAD',
      head: 'HEAD',
    };
    const admission = (async (): Promise<boolean> => {
      const resolved = await resolveDiffRepository(checkout).catch(() => null);
      return (
        resolved === repoPath &&
        (await diffScopeAdmitted(checkout, repoPath, {
          requestId: randomUUID(),
          caller: context.caller,
          metadata: {},
          signal,
        }).catch(() => false))
      );
    })();
    const admitted = await untilAborted(admission, signal, action).catch(
      (error: unknown): never => {
        throw deadline.aborted
          ? failure(
              'deadline_exceeded',
              `${action} The background service took too long to respond.`,
            )
          : error;
      },
    );
    if (!admitted) return direct();
    const disconnected = (): CanopyOperationError =>
      failure('unavailable', `${action} The background service disconnected.`);
    const read = async (): Promise<R> => {
      signal.throwIfAborted();
      const host = await options.hostContext();
      signal.throwIfAborted();
      const { client } = await options
        .connections()
        .get({ ...context.caller, authorityId: host.authorityId }, owner);
      signal.throwIfAborted();
      if (client.signal.aborted) throw disconnected();
      await assertWorkingDirectoryAvailable(repoPath);
      signal.throwIfAborted();
      const querySignal = AbortSignal.any([signal, client.signal]);
      let result: unknown;
      try {
        result = await untilAborted(
          send(
            client,
            { ...routedScope, authorityId: host.authorityId },
            {
              signal: querySignal,
              metadata: { deadlineAt },
              execution: daemonGitRequestExecution('repository-read'),
            },
          ),
          querySignal,
          action,
        );
      } catch (error) {
        if (client.signal.aborted && !signal.aborted) throw disconnected();
        throw error;
      }
      signal.throwIfAborted();
      if (client.signal.aborted) throw disconnected();
      const parsed = parse(result);
      if (parsed === null)
        throw failure(
          'internal',
          `${action} The background service returned an unreadable response.`,
        );
      return parsed;
    };
    try {
      const result = await untilAborted(read(), signal, action);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (deadline.aborted)
        throw failure(
          'deadline_exceeded',
          `${action} The background service took too long to respond.`,
        );
      if (signal.aborted)
        throw failure('cancelled', `${action} The request was cancelled.`);
      throw typedFailure(error, WORKER_GIT_FACT_ERROR_CODES, action);
    }
  }
  return {
    async branchList(
      params,
      context,
      request,
      direct,
    ): Promise<WorkerGitBranchListResult> {
      const target = routeTarget(
        'git.branch.list',
        params.scope,
        context,
        request,
      );
      if (target?.shape !== 'repository') return direct();
      const scope = {
        workspaceId: target.workspaceId,
        ...(target.worktreeId !== undefined && {
          worktreeId: target.worktreeId,
        }),
        ...(target.repoId !== undefined && { repoId: target.repoId }),
      };
      const selected: WorkerGitBranchListParams = {
        repository: params.repository,
        scope,
        ...(params.includeHeadState ? { includeHeadState: true } : {}),
        ...(params.exactWorktreeBaseBranch
          ? { exactWorktreeBaseBranch: true }
          : {}),
        ...(params.allowRemoteLookup === false
          ? { allowRemoteLookup: false }
          : {}),
      };
      const now = Date.now();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      let inFlight: { query: Promise<unknown>; lost: AbortSignal } | undefined;
      const read = async (): Promise<WorkerGitBranchListResult> => {
        signal.throwIfAborted();
        const requireRepository = async (): Promise<string> => {
          const repoPath = await options.repositoryPath(selected);
          signal.throwIfAborted();
          if (repoPath === null)
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'worker.git.branch.repositoryUnavailable',
              message: 'The workspace has no source repository.',
              retry: { kind: 'never' },
            });
          return repoPath;
        };
        const checkout =
          selected.repository.kind === 'checkout'
            ? await requireRepository()
            : undefined;
        const host = await options.hostContext();
        signal.throwIfAborted();
        const session = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        const client = session.client;
        const querySignal = AbortSignal.any([signal, client.signal]);
        const assertActive = (): void => {
          signal.throwIfAborted();
          if (client.signal.aborted)
            throw failure(
              'unavailable',
              "Couldn't list branches. The background service disconnected.",
            );
        };
        assertActive();
        if (
          client.manifest?.schemaRevisions?.get('worker.git.branch.list') !==
          WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION
        )
          throw new BranchListRevisionMismatch(branchListUnavailable().payload);
        const repoPath = checkout ?? (await requireRepository());
        assertActive();
        const execution = daemonGitRequestExecution(
          'branch-list',
          platform ?? undefined,
        );
        const hint = await readDefaultBranchHint(
          repoPath,
          {},
          platform === 'win32' ? signal : undefined,
          platform === 'win32' ? execution.childEnvironment : undefined,
        );
        signal.throwIfAborted();
        const warmWindows =
          platform === 'win32' &&
          hint !== null &&
          parseRemoteDefaultBranch(hint.defaultBranch, 'recorded-hint') !==
            null &&
          isGitDefaultBranchHintFresh(hint, now);
        assertActive();
        let result: unknown;
        try {
          const dispatched = client.query(
            'worker.git.branch.list',
            {
              ...selected,
              recordRemoteDefault: true,
              ...(warmWindows ? { allowRemoteLookup: false } : {}),
              scope: { ...scope, authorityId: host.authorityId },
              ...(hint && {
                defaultBranchHint: {
                  defaultBranch: hint.defaultBranch,
                  resolvedAt: new Date(hint.resolvedAt).toISOString(),
                },
              }),
            },
            {
              signal: querySignal,
              metadata: {
                deadlineAt: new Date(now + QUERY_DEADLINE_MS).toISOString(),
              },
              execution,
            },
          );
          inFlight = { query: dispatched, lost: client.signal };
          result = await untilAborted(dispatched, querySignal, BRANCH_LIST);
        } catch (error) {
          if (client.signal.aborted && !signal.aborted)
            throw failure(
              'unavailable',
              "Couldn't list branches. The background service disconnected.",
            );
          throw error;
        }
        assertActive();
        const parsed = WorkerGitBranchListResultSchema.safeParse(result);
        if (!parsed.success)
          throw failure(
            'internal',
            "Couldn't list branches. The background service returned an unreadable response.",
          );
        return parsed.data;
      };
      try {
        const result = await untilAborted(read(), signal, BRANCH_LIST);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (inFlight && signal.aborted && !deadline.aborted)
          await untilAborted(
            inFlight.query.catch(() => undefined),
            AbortSignal.any([deadline, inFlight.lost]),
            BRANCH_LIST,
          ).catch(() => undefined);
        if (deadline.aborted)
          throw failure(
            'deadline_exceeded',
            "Couldn't list branches. The background service took too long to respond.",
          );
        if (signal.aborted)
          throw failure(
            'cancelled',
            "Couldn't list branches. The request was cancelled.",
          );
        if (error instanceof BranchListRevisionMismatch) throw error;
        if (isElectronDaemonRefusal(error)) throw branchListUnavailable();
        throw typedFailure(
          error,
          WORKER_GIT_BRANCH_LIST_ERROR_CODES,
          BRANCH_LIST,
        );
      }
    },
    async worktreeHealth(
      params,
      context,
      request,
      direct,
      settle,
    ): Promise<WorkerGitWorktreeHealthGetResult> {
      const target = routeTarget(
        'git.worktree.health.get',
        params.scope,
        context,
        request,
      );
      if (target?.shape !== 'worktree') return direct();
      const scope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
      };
      const deadlineAt = new Date(Date.now() + QUERY_DEADLINE_MS).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      const aborted = (): CanopyOperationError | null => {
        if (deadline.aborted)
          return failure(
            'deadline_exceeded',
            `${WORKTREE_HEALTH} The background service took too long to respond.`,
          );
        return signal.aborted
          ? failure(
              'cancelled',
              `${WORKTREE_HEALTH} The request was cancelled.`,
            )
          : null;
      };
      let readable: boolean;
      try {
        readable = await untilAborted(
          options.workspaceManifestReadable?.(target.workspaceId) ??
            Promise.resolve(false),
          signal,
          WORKTREE_HEALTH,
        );
      } catch (error) {
        throw aborted() ?? error;
      }
      if (!readable) return direct();
      const disconnected = (): CanopyOperationError =>
        failure(
          'unavailable',
          `${WORKTREE_HEALTH} The background service disconnected.`,
        );
      const read = async (): Promise<WorkerGitWorktreeHealthGetResult> => {
        signal.throwIfAborted();
        const host = await options.hostContext();
        signal.throwIfAborted();
        const { client } = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const querySignal = AbortSignal.any([signal, client.signal]);
        let result: unknown;
        try {
          result = await untilAborted(
            client.query(
              'worker.git.worktree.health.get',
              { scope: { ...scope, authorityId: host.authorityId } },
              {
                signal: querySignal,
                metadata: { deadlineAt },
                execution: daemonGitRequestExecution('repository-read'),
              },
            ),
            querySignal,
            WORKTREE_HEALTH,
          );
        } catch (error) {
          if (client.signal.aborted && !signal.aborted) throw disconnected();
          throw error;
        }
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const parsed = WorkerGitWorktreeHealthGetResultSchema.safeParse(result);
        if (!parsed.success)
          throw failure(
            'internal',
            `${WORKTREE_HEALTH} The background service returned an unreadable response.`,
          );
        await settle?.(parsed.data);
        return parsed.data;
      };
      try {
        const result = await untilAborted(read(), signal, WORKTREE_HEALTH);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        throw (
          aborted() ??
          typedFailure(
            error,
            WORKER_GIT_WORKTREE_HEALTH_ERROR_CODES,
            WORKTREE_HEALTH,
          )
        );
      }
    },
    async changeSet(
      params,
      repoPath,
      context,
      request,
      direct,
    ): Promise<GitChangeSetSample | null> {
      const target = routeTarget(
        'git.diff.get',
        params.scope,
        context,
        request,
      );
      const { diffScopeAdmitted } = options;
      if (target?.shape !== 'repository' || target.worktreeId === undefined)
        return direct();
      const scope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
      };
      const deadlineAt = new Date(Date.now() + QUERY_DEADLINE_MS).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      const admission = (async (): Promise<boolean> => {
        const resolved = await resolveDiffRepository(params).catch(() => null);
        return (
          resolved === repoPath &&
          (await diffScopeAdmitted({ ...params, scope }, repoPath, {
            requestId: randomUUID(),
            caller: context.caller,
            metadata: {},
            signal,
          }).catch(() => false))
        );
      })();
      const admitted = await untilAborted(
        admission,
        signal,
        CHANGED_FILES,
      ).catch((error: unknown): never => {
        throw deadline.aborted
          ? failure(
              'deadline_exceeded',
              `${CHANGED_FILES} The background service took too long to respond.`,
            )
          : error;
      });
      if (!admitted) return direct();
      const disconnected = (): CanopyOperationError =>
        failure(
          'unavailable',
          `${CHANGED_FILES} The background service disconnected.`,
        );
      const read = async (): Promise<GitChangeSetSample> => {
        signal.throwIfAborted();
        const host = await options.hostContext();
        signal.throwIfAborted();
        const { client } = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        try {
          await assertWorkingDirectoryAvailable(repoPath);
        } catch (error) {
          return failedSample(params, error);
        }
        const querySignal = AbortSignal.any([signal, client.signal]);
        let result: unknown;
        try {
          result = await untilAborted(
            client.query(
              'worker.git.diff.get',
              {
                scope: { ...scope, authorityId: host.authorityId },
                repoId: params.repoId,
                base: params.base,
                head: params.head,
                revision: WORKER_GIT_DIFF_READS_REVISION,
              },
              {
                signal: querySignal,
                metadata: { deadlineAt },
                execution: daemonGitRequestExecution('repository-read'),
              },
            ),
            querySignal,
            CHANGED_FILES,
          );
        } catch (error) {
          if (client.signal.aborted && !signal.aborted) throw disconnected();
          throw error;
        }
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const parsed = WorkerGitDiffGetResultSchema.safeParse(result);
        if (!parsed.success || parsed.data.reads === undefined)
          throw failure(
            'internal',
            `${CHANGED_FILES} The background service returned an unreadable response.`,
          );
        return changeSetSample(params, repoPath, parsed.data.reads);
      };
      try {
        const sample = await untilAborted(read(), signal, CHANGED_FILES);
        signal.throwIfAborted();
        return sample;
      } catch (error) {
        if (deadline.aborted)
          throw failure(
            'deadline_exceeded',
            `${CHANGED_FILES} The background service took too long to respond.`,
          );
        if (signal.aborted)
          throw failure(
            'cancelled',
            `${CHANGED_FILES} The request was cancelled.`,
          );
        throw typedFailure(error, WORKER_GIT_DIFF_ERROR_CODES, CHANGED_FILES);
      }
    },
    async remoteGet<T>(
      params: WorkerGitRemoteGetParams,
      context: CanopyQueryOptions,
      request: DaemonGitRouteRequest,
      direct: () => Promise<T>,
    ): Promise<WorkerGitRemoteGetResult | T> {
      const target =
        params.repository.kind === 'recorded'
          ? routeTarget('git.remote.get', params.scope, context, request)
          : null;
      if (target?.shape !== 'repository' || target.worktreeId !== undefined)
        return direct();
      const scope = {
        workspaceId: target.workspaceId,
        ...(target.repoId !== undefined && { repoId: target.repoId }),
      };
      const deadlineAt = new Date(Date.now() + QUERY_DEADLINE_MS).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      const disconnected = (): CanopyOperationError =>
        failure(
          'unavailable',
          `${REMOTE} The background service disconnected.`,
        );
      const read = async (): Promise<WorkerGitRemoteGetResult> => {
        signal.throwIfAborted();
        const host = await options.hostContext();
        signal.throwIfAborted();
        const { client } = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const querySignal = AbortSignal.any([signal, client.signal]);
        let result: unknown;
        try {
          result = await untilAborted(
            client.query(
              'worker.git.remote.get',
              {
                scope: { ...scope, authorityId: host.authorityId },
                repository: params.repository,
              },
              {
                signal: querySignal,
                metadata: { deadlineAt },
                execution: daemonGitRequestExecution('repository-read'),
              },
            ),
            querySignal,
            REMOTE,
          );
        } catch (error) {
          if (client.signal.aborted && !signal.aborted) throw disconnected();
          throw error;
        }
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const parsed = WorkerGitRemoteGetResultSchema.safeParse(result);
        if (!parsed.success)
          throw failure(
            'internal',
            `${REMOTE} The background service returned an unreadable response.`,
          );
        return parsed.data;
      };
      try {
        const result = await untilAborted(read(), signal, REMOTE);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (deadline.aborted)
          throw failure(
            'deadline_exceeded',
            `${REMOTE} The background service took too long to respond.`,
          );
        if (signal.aborted)
          throw failure('cancelled', `${REMOTE} The request was cancelled.`);
        throw typedFailure(error, WORKER_GIT_REMOTE_GET_ERROR_CODES, REMOTE);
      }
    },
    mergeBase: (params, repoPath, context, request, direct) =>
      factRead(
        'git.mergeBase.get',
        MERGE_BASE,
        params.scope,
        repoPath,
        context,
        request,
        direct,
        (client, scope, queryOptions) =>
          client.query(
            'worker.git.mergeBase.get',
            { scope, candidates: params.candidates },
            queryOptions,
          ),
        (result) => {
          const parsed = WorkerGitMergeBaseGetResultSchema.safeParse(result);
          return parsed.success ? parsed.data : null;
        },
      ),
    branchPublication: (params, repoPath, context, request, direct) =>
      factRead(
        'git.branch.publication.get',
        PUBLICATION,
        params.scope,
        repoPath,
        context,
        request,
        direct,
        (client, scope, queryOptions) =>
          client.query(
            'worker.git.branch.publication.get',
            { scope },
            queryOptions,
          ),
        (result) => {
          const parsed =
            WorkerGitBranchPublicationGetResultSchema.safeParse(result);
          return parsed.success ? parsed.data : null;
        },
      ),
    async executable<T>(
      params: { readonly recheck: boolean },
      context: CanopyQueryOptions,
      request: DaemonGitRouteRequest,
      direct: () => Promise<T>,
    ): Promise<WorkerGitExecutableGetResult | T> {
      if (
        platform === null ||
        READ_ROUTE_PREREQUISITES['git.executable.get'].kind !== 'eligible' ||
        READ_ROUTE_TABLE['git.executable.get'][platform].kind !== 'eligible' ||
        !isLocalWindowCaller(context.caller, request.sender.id)
      )
        return direct();
      assertServing('git.executable.get');
      const deadlineAt = new Date(Date.now() + QUERY_DEADLINE_MS).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(QUERY_DEADLINE_MS);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      const disconnected = (): CanopyOperationError =>
        failure(
          'unavailable',
          `${EXECUTABLE} The background service disconnected.`,
        );
      const read = async (): Promise<WorkerGitExecutableGetResult> => {
        signal.throwIfAborted();
        const host = await options.hostContext();
        signal.throwIfAborted();
        const { client } = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const querySignal = AbortSignal.any([signal, client.signal]);
        let result: unknown;
        try {
          result = await untilAborted(
            client.query(
              'worker.git.executable.get',
              {
                scope: { authorityId: host.authorityId },
                recheck: params.recheck,
                revision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
              },
              { signal: querySignal, metadata: { deadlineAt } },
            ),
            querySignal,
            EXECUTABLE,
          );
        } catch (error) {
          if (client.signal.aborted && !signal.aborted) throw disconnected();
          throw error;
        }
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        const parsed = WorkerGitExecutableGetResultSchema.safeParse(result);
        if (
          !parsed.success ||
          parsed.data.path === undefined ||
          parsed.data.message === undefined
        )
          throw failure(
            'internal',
            `${EXECUTABLE} The background service returned an unreadable response.`,
          );
        return parsed.data;
      };
      try {
        const result = await untilAborted(read(), signal, EXECUTABLE);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (deadline.aborted)
          throw failure(
            'deadline_exceeded',
            `${EXECUTABLE} The background service took too long to respond.`,
          );
        if (signal.aborted)
          throw failure(
            'cancelled',
            `${EXECUTABLE} The request was cancelled.`,
          );
        throw typedFailure(
          error,
          WORKER_GIT_EXECUTABLE_ERROR_CODES,
          EXECUTABLE,
        );
      }
    },
    ownerFor: (sender) => options.lifetime.ownerFor(sender),
    dispose: (): void => lifetime.abort(),
  };
}
