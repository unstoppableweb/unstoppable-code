import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  WorkerGitBranchCreateParams,
  WorkerGitBranchCreateResult,
  WorkerGitBranchDeleteParams,
  WorkerGitBranchDeleteResult,
  WorkerGitBranchRenameParams,
  WorkerGitBranchRenameResult,
  WorkerGitCheckoutParams,
  WorkerGitCheckoutResult,
  WorkerGitCheckoutScope,
  WorkerGitCommitParams,
  WorkerGitFetchParams,
  WorkerGitFetchResult,
  WorkerGitMergeParams,
  WorkerGitMergeResult,
  WorkerGitOperationHandle,
  WorkerGitPullParams,
  WorkerGitPullResult,
  WorkerGitPushParams,
} from '@canopy/protocol/canopy-core';
import { GitCheckoutCreationError } from '@canopy/core-runtime/node/git';
import { daemonGitRequestExecution } from './daemon-git-environment';
import {
  evaluateLocalRouteTarget,
  resolveReadRoutePlatform,
  type ReadRouteLookups,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import type {
  CallerLifetimeSender,
  ElectronDaemonCallerLifetime,
} from './electron-daemon-caller-lifetime';
import { isDaemonRoutableWindowSender } from './daemon-routable-caller';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { WorkerGitWriteDispatcher } from './worker-git-adapter';
import type { WorkerGitCommitPushDispatcher } from './worker-git-commit-push-adapter';
import type { WorkerGitMergeDispatcher } from './worker-git-merge-adapter';
import type { WorkerGitSyncDispatcher } from './worker-git-sync-adapter';

/** The Git writes this route may send to the daemon (CAN-4731). */
export type DaemonGitWriteOperation =
  | 'worker.git.checkout'
  | 'worker.git.branch.rename'
  | 'worker.git.fetch'
  | 'worker.git.pull'
  | 'worker.git.push'
  | 'worker.git.merge'
  | 'worker.git.branch.create';

/**
 * Per-platform production selection (CAN-4731). Windows waits on CAN-4732.
 * Push is routed: with no GitHub credential in the daemon's vault it pushes
 * with the request's token-free environment, as main does. The daemon's
 * fence admits a merge against every recorded worktree of its workspace,
 * including the one its base branch is checked out in. Branch delete is
 * fenced the same way on the daemon, but no window sends it yet: its
 * lifecycle callers delete in process until CAN-4098 moves them. Commit
 * stays in process: a routed failure carries no Git text (CAN-7113), which
 * the pre-commit failure hook hands to its action, and a cancel can't land
 * between the daemon's staging and commit. Branch create is routed: its
 * partial failure crosses as the typed worker.git.branch.creationIncomplete
 * with the branch and whether it was created, so the desktop answers it as
 * in process.
 */
export const DAEMON_GIT_WRITE_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitWriteOperation>>
> = {
  darwin: new Set([
    'worker.git.checkout',
    'worker.git.branch.rename',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
  win32: new Set(),
  linux: new Set([
    'worker.git.checkout',
    'worker.git.branch.rename',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
};

const NO_SELECTION: ReadonlySet<DaemonGitWriteOperation> = new Set();

const EXCLUDED_WORKSPACES = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);

// The daemon's recorded checkout resolver serves workspace worktrees; cowork
// homes stay in process, as for the Git reads.
const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
]);

export interface DaemonGitWriteClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonGitWriteRouteOptions {
  readonly lifetime: ElectronDaemonCallerLifetime;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{ readonly client: DaemonGitWriteClient }>;
  };
  readonly hostContext: () => Promise<{ readonly authorityId: string }>;
  readonly workspaceType: (workspaceId: string) => WorkspaceType | null;
  readonly resolveWorktreeTargetIds: ReadRouteLookups['resolveWorktreeTargetIds'];
  readonly platform?: ReadRoutePlatform | null;
  /** Test-only selection; production uses {@link DAEMON_GIT_WRITE_PRODUCTION_SELECTION}. */
  readonly selectable?: ReadonlySet<DaemonGitWriteOperation>;
  /** Called with each routed write's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
}

/** The trusted IPC sender a window's Git write arrived on. */
export interface DaemonGitWriteRequest {
  readonly sender: CallerLifetimeSender & { readonly id: number };
}

/** How one routed call reaches the daemon client, with its mapped scope. */
type Send<Result> = (
  client: DaemonGitWriteClient,
  scope: WorkerGitCheckoutScope,
  signal: AbortSignal,
) => Promise<Result>;

export interface DaemonGitWriteRoute {
  /**
   * Runs `operation` on the daemon when it is selected on this platform, the
   * caller is the requesting window's, the scope names a routed worktree and
   * the daemon offers the operation on this caller's connection; otherwise
   * runs `direct`. It decides before any dispatch and never falls back after
   * one: a lost answer is refused as "may have completed".
   */
  run<Result>(
    operation: DaemonGitWriteOperation,
    scope: WorkerGitCheckoutScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    send: Send<Result>,
    direct: () => Promise<Result>,
  ): Promise<Result>;
}

function cancelled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The requesting window closed or reloaded.',
    retry: { kind: 'never' },
  });
}

function mayHaveCompleted(key: string | undefined): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The Git change may have completed. Check the repository before trying again.',
    ...(key !== undefined && { details: { idempotencyKey: key } }),
    retry: { kind: 'same_idempotency_key' },
  });
}

/**
 * A routed create's partial failure, the typed creationIncomplete with its
 * state summary, as the in-process host error it stands for (CAN-4731), so
 * worktree:create-branch answers it exactly as in process.
 */
function asCreationFailure(error: unknown): unknown {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : null;
  const details = payload?.details;
  if (
    payload?.code !== 'worker.git.branch.creationIncomplete' ||
    details === null ||
    typeof details !== 'object' ||
    Array.isArray(details) ||
    typeof details.branch !== 'string'
  )
    return error;
  return new CanopyOperationError(
    payload,
    new GitCheckoutCreationError(
      details.branch,
      typeof details.branchExists === 'boolean'
        ? details.branchExists
        : undefined,
      payload.message,
      error,
    ),
  );
}

/** Constructing the route makes no daemon contact. */
export function createDaemonGitWriteRoute(
  options: DaemonGitWriteRouteOptions,
): DaemonGitWriteRoute {
  const platform =
    options.platform === undefined
      ? resolveReadRoutePlatform()
      : options.platform;
  const selectable =
    options.selectable ??
    (platform === null
      ? NO_SELECTION
      : DAEMON_GIT_WRITE_PRODUCTION_SELECTION[platform]);
  return {
    async run(operation, scope, caller, request, send, direct) {
      if (!request || !selectable.has(operation)) return direct();
      // A write routes only for the window that sent it (CAN-8983): never a
      // bridge, an agent action or a renderer relay surface.
      if (
        (operation === 'worker.git.merge' ||
          operation === 'worker.git.branch.create') &&
        !isDaemonRoutableWindowSender(caller, request.sender.id)
      )
        return direct();
      const target = evaluateLocalRouteTarget({
        shape: 'repository',
        scope,
        caller,
        senderId: request.sender.id,
        lookups: {
          workspaceType: options.workspaceType,
          resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
          excludedWorkspaceIds: EXCLUDED_WORKSPACES,
          routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
        },
      });
      if (target?.shape !== 'repository' || target.worktreeId === undefined)
        return direct();
      // Bound once, before any await, so a reload cannot pass the request on.
      const owner = options.lifetime.ownerFor(request.sender);
      let client: DaemonGitWriteClient;
      let authorityId: string;
      try {
        ({ authorityId } = await options.hostContext());
        ({ client } = await options
          .connections()
          .get({ ...caller, authorityId }, owner));
      } catch (error) {
        if (owner.aborted) throw cancelled();
        // Nothing was sent: an unreachable daemon keeps the in-process path.
        if (daemonUnreachableReason(error) !== null) return direct();
        throw error;
      }
      if (owner.aborted) throw cancelled();
      // A daemon that holds no Git write grant for this peer, such as one
      // this app attached to but did not launch, advertises none.
      if (!client.manifest.has('operations', operation)) return direct();
      const mapped: WorkerGitCheckoutScope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
        ...(target.repoId !== undefined && { repoId: target.repoId }),
        authorityId,
      };
      const signal = AbortSignal.any([owner, client.signal]);
      const pending = send(client, mapped, signal).catch((error: unknown) => {
        const payload =
          error instanceof CanopyClientError ||
          error instanceof CanopyOperationError
            ? error.payload
            : null;
        if (
          payload?.retry.kind === 'same_idempotency_key' ||
          owner.aborted ||
          client.signal.aborted
        ) {
          const details = payload?.details;
          const key =
            details !== null &&
            typeof details === 'object' &&
            !Array.isArray(details) &&
            typeof details.idempotencyKey === 'string'
              ? details.idempotencyKey
              : undefined;
          throw mayHaveCompleted(key);
        }
        throw error instanceof CanopyClientError
          ? new CanopyOperationError(error.payload)
          : error;
      });
      options.track?.(pending);
      return pending;
    },
  };
}

type RoutedArgs =
  | [
      name: 'worker.git.checkout',
      params: WorkerGitCheckoutParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.branch.create',
      params: WorkerGitBranchCreateParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.branch.rename',
      params: WorkerGitBranchRenameParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.branch.delete',
      params: WorkerGitBranchDeleteParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.fetch',
      params: WorkerGitFetchParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.pull',
      params: WorkerGitPullParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.commit',
      params: WorkerGitCommitParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.push',
      params: WorkerGitPushParams,
      options: CanopyInstructionOptions,
    ]
  | [
      name: 'worker.git.merge',
      params: WorkerGitMergeParams,
      options: CanopyInstructionOptions,
    ];

/** Every Git write projection's dispatcher, as the runtime's own satisfies. */
export type DesktopGitWriteDispatcher = WorkerGitWriteDispatcher &
  WorkerGitSyncDispatcher &
  WorkerGitCommitPushDispatcher &
  WorkerGitMergeDispatcher;

/**
 * The dispatcher a window's Git write projections take: each call asks
 * `route` and otherwise runs on `direct`, the in-process dispatcher. Without
 * a request (a call with no window sender) every call stays in process.
 */
export class RoutedGitWriteDispatcher implements DesktopGitWriteDispatcher {
  constructor(
    private readonly route: DaemonGitWriteRoute,
    private readonly direct: DesktopGitWriteDispatcher,
    private readonly request: DaemonGitWriteRequest | undefined,
  ) {}

  instruction(
    name: 'worker.git.checkout',
    params: WorkerGitCheckoutParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitCheckoutResult>;
  instruction(
    name: 'worker.git.branch.create',
    params: WorkerGitBranchCreateParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitBranchCreateResult>;
  instruction(
    name: 'worker.git.branch.rename',
    params: WorkerGitBranchRenameParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitBranchRenameResult>;
  instruction(
    name: 'worker.git.branch.delete',
    params: WorkerGitBranchDeleteParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitBranchDeleteResult>;
  instruction(
    name: 'worker.git.fetch',
    params: WorkerGitFetchParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitFetchResult>;
  instruction(
    name: 'worker.git.pull',
    params: WorkerGitPullParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitPullResult>;
  instruction(
    name: 'worker.git.commit',
    params: WorkerGitCommitParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitOperationHandle>;
  instruction(
    name: 'worker.git.push',
    params: WorkerGitPushParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitOperationHandle>;
  instruction(
    name: 'worker.git.merge',
    params: WorkerGitMergeParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitMergeResult>;
  instruction(
    ...args: RoutedArgs
  ): Promise<
    | WorkerGitCheckoutResult
    | WorkerGitBranchCreateResult
    | WorkerGitBranchRenameResult
    | WorkerGitBranchDeleteResult
    | WorkerGitFetchResult
    | WorkerGitPullResult
    | WorkerGitOperationHandle
    | WorkerGitMergeResult
  > {
    const { route, direct, request } = this;
    // Built inside the request's async context, once per call.
    const call = (
      options: CanopyInstructionOptions,
      signal: AbortSignal,
    ): {
      readonly signal: AbortSignal;
      readonly metadata?: CanopyInstructionOptions['metadata'];
      readonly execution: ReturnType<typeof daemonGitRequestExecution>;
    } => ({
      signal,
      ...(options.metadata && { metadata: options.metadata }),
      execution: daemonGitRequestExecution('repository-write'),
    });
    switch (args[0]) {
      case 'worker.git.checkout': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.checkout',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.branch.create': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client
              .instruction(
                'worker.git.branch.create',
                { ...params, scope },
                call(options, signal),
              )
              .catch((error: unknown) => {
                throw asCreationFailure(error);
              }),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.branch.rename': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.branch.rename',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.branch.delete': {
        // Never routed: see DAEMON_GIT_WRITE_PRODUCTION_SELECTION.
        const [name, params, options] = args;
        return direct.instruction(name, params, options);
      }
      case 'worker.git.fetch': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.fetch',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.pull': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.pull',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.commit': {
        // Never routed: see DAEMON_GIT_WRITE_PRODUCTION_SELECTION.
        const [name, params, options] = args;
        return direct.instruction(name, params, options);
      }
      case 'worker.git.push': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.push',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
      case 'worker.git.merge': {
        const [name, params, options] = args;
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.merge',
              { ...params, scope },
              call(options, signal),
            ),
          () => direct.instruction(name, params, options),
        );
      }
    }
  }
}
