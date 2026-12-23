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
  type CanopyHostExecution,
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
import { resolveDiffRepository, resolveRepository } from './worker-git-adapter';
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
  type ReadRouteLookups,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import type {
  ElectronDaemonCallerLifetime,
  CallerLifetimeSender,
} from './electron-daemon-caller-lifetime';

export interface DaemonGitQueryClient {
  readonly signal: AbortSignal;
  readonly manifest?: Pick<CanopyEffectiveManifest, 'schemaRevisions'>;
  /** The attached daemon's handshake; absent on a test double. */
  readonly identity?: Pick<
    CanopyRuntimeIdentity,
    'runtimeId' | 'daemonEpoch' | 'buildVersion'
  >;
  /** Each route validates the answer against its operation's result schema. */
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

/** The reads this route may send to the daemon. */
export type DaemonGitRouteOperation =
  | 'git.branch.list'
  | 'git.worktree.health.get'
  | 'git.diff.get'
  | 'git.mergeBase.get'
  | 'git.branch.publication.get'
  | 'git.remote.get'
  | 'git.executable.get';

/** One comparison of `activity:changed-files`, with its base resolved. */
export type DaemonChangeSetParams = Omit<
  WorkerGitDiffGetParams,
  'revision' | 'paths' | 'contextLines'
> & { readonly base: string };

export interface DaemonGitRouteRequest {
  readonly sender: CallerLifetimeSender & { readonly id: number };
  /**
   * The sender's document owner when the request arrived (`ownerFor`), so
   * work the handler does first cannot pass to a replacement document.
   */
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
  /** Test-only selection; production uses {@link DAEMON_GIT_PRODUCTION_SELECTION}. */
  readonly selectable?: ReadonlySet<DaemonGitRouteOperation>;
  readonly queryDeadlineMs?: number;
  readonly execution?: () => CanopyHostExecution;
  readonly repositoryPath?: (
    params: WorkerGitBranchListParams,
  ) => Promise<string | null>;
  /**
   * Whether main reads the workspace manifest the way the daemon will. The
   * daemon refuses a workspace whose manifest it cannot read, while main still
   * records an issue, so health stays in process then; without this input
   * health is never routed.
   */
  readonly workspaceManifestReadable?: (
    workspaceId: string,
  ) => Promise<boolean>;
  /** The checkout a diff scope names in main; defaults to the in-process host's. */
  readonly diffRepositoryPath?: (
    params: DaemonChangeSetParams,
  ) => Promise<string | null>;
  /**
   * Whether the daemon's recorded resolver names `repoPath` for this
   * comparison; without this input changed files are never routed.
   */
  readonly diffScopeAdmitted?: (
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
  /**
   * Codes only (q-49): the private issue detail stays in main (CAN-7188).
   * `settle` runs main's follow-up on a daemon answer within the request's
   * lifetime; a retired document or the deadline ends it, and the route
   * checks the request again before handing the answer back to be recorded.
   */
  worktreeHealth(
    params: WorkerGitWorktreeHealthGetParams,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitWorktreeHealthGetResult>,
    settle?: (result: WorkerGitWorktreeHealthGetResult) => Promise<void>,
  ): Promise<WorkerGitWorktreeHealthGetResult>;
  /**
   * A comparison's reads for the legacy changed-files lists (CAN-4729):
   * revision 3's answer as the sample the in-process call captures. A scope
   * main resolves to a checkout other than `repoPath` reads in process.
   */
  changeSet(
    params: DaemonChangeSetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    /** `signal` stops the in-process Git reads, for a fallback after the daemon was tried. */
    direct: (signal?: AbortSignal) => Promise<GitChangeSetSample | null>,
  ): Promise<GitChangeSetSample | null>;
  /**
   * A recorded checkout's `origin` for the GitHub slug (CAN-4729), the one
   * caller that needs only the endpoint's host and path; callers that need
   * the URL as Git printed it keep the in-process read.
   */
  remoteGet<T>(
    params: WorkerGitRemoteGetParams,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<T>,
  ): Promise<WorkerGitRemoteGetResult | T>;
  /**
   * A recorded checkout's merge base with HEAD for the first existing
   * candidate (CAN-6803): committed changed files and the window diff-stats
   * base. Which candidates to send, and any default-branch fallback, stay
   * with the caller. Admitted as changed files are: a worktree scope main
   * resolves to `repoPath`, which the daemon's own resolver names too.
   */
  mergeBase(
    params: WorkerGitMergeBaseGetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitMergeBaseGetResult>,
  ): Promise<WorkerGitMergeBaseGetResult>;
  /** Whether the current branch has a local `origin` tracking ref (CAN-6803), for pull request creation. */
  branchPublication(
    params: WorkerGitBranchPublicationGetParams,
    repoPath: string,
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<WorkerGitBranchPublicationGetResult>,
  ): Promise<WorkerGitBranchPublicationGetResult>;
  /**
   * The machine's Git executable status for a local window (CAN-9905):
   * revision 2's answer, with the selected Git's path and message. Remote
   * bridge callers keep the in-process detection.
   */
  executable<T>(
    params: { readonly recheck: boolean },
    options: CanopyQueryOptions,
    request: DaemonGitRouteRequest,
    direct: () => Promise<T>,
  ): Promise<WorkerGitExecutableGetResult | T>;
  /** The sender's current document owner, for `DaemonGitRouteRequest.owner`. */
  ownerFor(sender: DaemonGitRouteRequest['sender']): AbortSignal;
  dispose(): void;
}

const EXCLUDED_WORKSPACES = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);
// The daemon's recorded Git reader refuses cowork records, so cowork branch
// lists and health checks (and the standalone-chat sentinel resolving to one)
// stay in process.
// shortcut: the daemon's reader refuses every scope while one index row is unreadable, with no fallback; CAN-7675 fixes the reader for branch lists and health.
const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
]);

/**
 * Per-platform production selection (CAN-4729, GA4b, CAN-9905): reads that may
 * leave for the daemon on macOS, Linux and Windows. Windows joined in CAN-9905
 * once the five fact commands (`head-commit`, `symbolic-head`, `ref-object`,
 * `origin-ref-object`, `merge-base`) entered the Windows native-job repository
 * manifest (`REPOSITORY_CLOSURE`) and `READ_ROUTE_TABLE` qualified the six
 * routed Git reads. Every eligible Windows `git.branch.list` routes too
 * (CAN-9912): its `origin` lookup is silent, and sign-in is the user's own
 * separate step.
 * `git.executable.get` (CAN-9905) reports the daemon's own Git selection,
 * with its path and message (revision 2), on every platform: the daemon runs
 * the routed Git, and it selects with the same shared policy and saved
 * preference main does. Listed literally, so a new read never becomes
 * selectable by accident.
 */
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
const NO_SELECTION: ReadonlySet<DaemonGitRouteOperation> = new Set();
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

export class BranchListRevisionMismatch extends CanopyOperationError {}

export function branchListUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: "Couldn't list branches. The background service is unavailable.",
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

/**
 * Wire errors have no host cause. Keep only this operation's declared codes.
 * Main's own Git environment refusal keeps its app error code (CAN-10730):
 * nothing was sent, and the person can fix it.
 */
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
  if (
    !(
      error instanceof CanopyClientError ||
      error instanceof CanopyOperationError
    )
  )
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

/** A revision-3 read as the in-process outcome: over its bound, legacy blanks it. */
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

/** Every read failed with `error`, as the in-process call captures it. */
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
    // A confined skip is re-estimated as in process, over the whole prefix:
    // the 100,000-line running ceiling is the estimator's own, not per file.
    untrackedEstimates:
      listed !== null && estimated.some(({ confined }) => confined === true)
        ? await estimateUntrackedChanges(repoPath, listed)
        : estimated.map(({ insertions, binary }) => ({ insertions, binary })),
  };
}

/** Decide once before contact. Selected reads never fall back, even on disconnect. */
export function createDaemonGitRoute(
  options: DaemonGitRouteOptions,
): DaemonGitRoute {
  const platform =
    options.platform === undefined
      ? resolveReadRoutePlatform()
      : options.platform;
  const selectable =
    options.selectable ??
    (platform === null
      ? NO_SELECTION
      : DAEMON_GIT_PRODUCTION_SELECTION[platform]);
  const lifetime = new AbortController();
  /** One CAN-6803 fact read: the guard decides once, then the daemon answers or the read fails typed. */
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
    const target =
      !lifetime.signal.aborted && selectable.has(operation)
        ? evaluateReadRoute({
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
          })
        : null;
    const { diffScopeAdmitted } = options;
    if (
      target?.shape !== 'repository' ||
      target.worktreeId === undefined ||
      diffScopeAdmitted === undefined
    )
      return direct();
    const routedScope = {
      workspaceId: target.workspaceId,
      worktreeId: target.worktreeId,
      repoId: target.repoId ?? WORKSPACE_ROOT_REPO_ID,
    };
    const deadlineMs = options.queryDeadlineMs ?? 60_000;
    const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
    const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = AbortSignal.any([
      owner,
      lifetime.signal,
      deadline,
      ...(context.signal ? [context.signal] : []),
    ]);
    // The changed-files admission: the checkout main and the daemon both name.
    const checkout: DaemonChangeSetParams = {
      scope: { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
      repoId: routedScope.repoId,
      base: 'HEAD',
      head: 'HEAD',
    };
    const admission = (async (): Promise<boolean> => {
      const resolved = await (
        options.diffRepositoryPath ?? resolveDiffRepository
      )(checkout).catch(() => null);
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
      // A folder being retired fails its reads, as Git in process would.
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
              execution:
                options.execution?.() ??
                daemonGitRequestExecution('repository-read'),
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
      const target =
        !lifetime.signal.aborted && selectable.has('git.branch.list')
          ? evaluateReadRoute({
              operation: 'git.branch.list',
              platform,
              caller: context.caller,
              senderId: request.sender.id,
              scope: params.scope,
              lookups: {
                workspaceType: options.workspaceType,
                resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
                excludedWorkspaceIds: EXCLUDED_WORKSPACES,
                routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
              },
            })
          : null;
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
      const deadline = AbortSignal.timeout(options.queryDeadlineMs ?? 60_000);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      // CAN-9912: the dispatched query, which a caller's cancellation waits
      // for, and the connection whose loss ends that wait.
      let inFlight: { query: Promise<unknown>; lost: AbortSignal } | undefined;
      const read = async (): Promise<WorkerGitBranchListResult> => {
        signal.throwIfAborted();
        const requireRepository = async (): Promise<string> => {
          const repoPath = await (options.repositoryPath ?? resolveRepository)(
            selected,
          );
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
        // Checkout resolution only reads workspace records. Home may run
        // rev-parse to find the reference root, so defer it until negotiation.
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
        // Dev worktrees share the data root and package version. Check the
        // attached session before even running Git to resolve the hint.
        if (
          client.manifest?.schemaRevisions?.get('worker.git.branch.list') !==
          WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION
        )
          throw new BranchListRevisionMismatch(branchListUnavailable().payload);
        const repoPath = checkout ?? (await requireRepository());
        assertActive();
        // Resolve the hint against the same effective origin as the daemon.
        const execution =
          options.execution?.() ??
          daemonGitRequestExecution('branch-list', platform ?? undefined);
        const hint = await readDefaultBranchHint(
          repoPath,
          {},
          platform === 'win32' ? signal : undefined,
          platform === 'win32' ? execution.childEnvironment : undefined,
        );
        signal.throwIfAborted();
        // CAN-9912 (Ruling 18:45): every eligible Windows list runs in the
        // daemon, whose lookup is silent (no prompt); a fresh hint still
        // forbids contacting `origin`, so the TTL boundary cannot start one.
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
                  // The legacy store accepts any Date.parse spelling; the wire is UTC.
                  resolvedAt: new Date(hint.resolvedAt).toISOString(),
                },
              }),
            },
            {
              signal: querySignal,
              metadata: {
                deadlineAt: new Date(
                  now + (options.queryDeadlineMs ?? 60_000),
                ).toISOString(),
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
        // CAN-9912: the daemon alone records a remote-verified default and
        // repairs origin/HEAD, before it answers.
        const result = await untilAborted(read(), signal, BRANCH_LIST);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        // CAN-9912: a cancelled list settles once the daemon has answered it,
        // which the client waits for after delivering the cancel, so no
        // daemon write for it starts later. Deadline or connection loss
        // still ends the wait.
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
        // W5 can start between selecting the route and attaching or sending.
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
      const target =
        !lifetime.signal.aborted && selectable.has('git.worktree.health.get')
          ? evaluateReadRoute({
              operation: 'git.worktree.health.get',
              platform,
              caller: context.caller,
              senderId: request.sender.id,
              scope: params.scope,
              lookups: {
                workspaceType: options.workspaceType,
                resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
                excludedWorkspaceIds: EXCLUDED_WORKSPACES,
                routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
              },
            })
          : null;
      if (target?.shape !== 'worktree') return direct();
      const scope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
      };
      const deadlineMs = options.queryDeadlineMs ?? 60_000;
      const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
      // Held before the manifest read, so a document retired during it cancels the check.
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(deadlineMs);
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
                execution:
                  options.execution?.() ??
                  daemonGitRequestExecution('repository-read'),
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
        // Git it has started may finish after an abort; its answer is dropped.
        await settle?.(parsed.data);
        return parsed.data;
      };
      try {
        const result = await untilAborted(read(), signal, WORKTREE_HEALTH);
        // No event turn lies between this check and the caller's record.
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
      const target =
        !lifetime.signal.aborted && selectable.has('git.diff.get')
          ? evaluateReadRoute({
              operation: 'git.diff.get',
              platform,
              caller: context.caller,
              senderId: request.sender.id,
              scope: params.scope,
              lookups: {
                workspaceType: options.workspaceType,
                resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
                excludedWorkspaceIds: EXCLUDED_WORKSPACES,
                routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
              },
            })
          : null;
      const { diffScopeAdmitted } = options;
      if (
        target?.shape !== 'repository' ||
        target.worktreeId === undefined ||
        diffScopeAdmitted === undefined
      )
        return direct();
      const scope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
      };
      const deadlineMs = options.queryDeadlineMs ?? 60_000;
      const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
      // Held before resolution and admission, so a document retired during
      // them cancels the read.
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(deadlineMs);
      const signal = AbortSignal.any([
        owner,
        lifetime.signal,
        deadline,
        ...(context.signal ? [context.signal] : []),
      ]);
      // A scope main cannot resolve or admit gets the in-process call's own answer.
      const admission = (async (): Promise<boolean> => {
        const resolved = await (
          options.diffRepositoryPath ?? resolveDiffRepository
        )(params).catch(() => null);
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
      // Both stages read the filesystem; a retired document or the deadline
      // settles the request without waiting for them.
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
        // shortcut: the first read after launch sets up the daemon connection (~1.1 s vs ~0.37 s in process), warm the daemon connection at launch once routed reads are the default
        const { client } = await options
          .connections()
          .get({ ...context.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        if (client.signal.aborted) throw disconnected();
        // A folder being retired fails its reads, as Git in process would.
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
                execution:
                  options.execution?.() ??
                  daemonGitRequestExecution('repository-read'),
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
        !lifetime.signal.aborted &&
        selectable.has('git.remote.get') &&
        params.repository.kind === 'recorded'
          ? evaluateReadRoute({
              operation: 'git.remote.get',
              platform,
              caller: context.caller,
              senderId: request.sender.id,
              scope: params.scope,
              lookups: {
                workspaceType: options.workspaceType,
                resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
                excludedWorkspaceIds: EXCLUDED_WORKSPACES,
                routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
              },
            })
          : null;
      if (target?.shape !== 'repository' || target.worktreeId !== undefined)
        return direct();
      const scope = {
        workspaceId: target.workspaceId,
        ...(target.repoId !== undefined && { repoId: target.repoId }),
      };
      const deadlineMs = options.queryDeadlineMs ?? 60_000;
      const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(deadlineMs);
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
                execution:
                  options.execution?.() ??
                  daemonGitRequestExecution('repository-read'),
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
      // Git selection is per machine: only the local window's own call
      // leaves, with the empty scope the host serves.
      if (
        lifetime.signal.aborted ||
        platform === null ||
        !selectable.has('git.executable.get') ||
        READ_ROUTE_PREREQUISITES['git.executable.get'].kind !== 'eligible' ||
        READ_ROUTE_TABLE['git.executable.get'][platform].kind !== 'eligible' ||
        !isLocalWindowCaller(context.caller, request.sender.id)
      )
        return direct();
      const deadlineMs = options.queryDeadlineMs ?? 60_000;
      const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
      const owner = request.owner ?? options.lifetime.ownerFor(request.sender);
      const deadline = AbortSignal.timeout(deadlineMs);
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
          // No `_execution`: selection keeps the daemon's own environment (CAN-5496).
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
        // Revision 2 always carries both fields; a revision 1 answer cannot
        // fill the legacy status.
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
