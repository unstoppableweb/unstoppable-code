import { CanopyClientError } from '@canopy/core-client';
import {
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  CanopyOperationError,
} from '@canopy/core-runtime/runtime/errors';
import { type CanopyInstructionOptions } from '@canopy/core-runtime';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import {
  WORKER_GIT_BRANCH_CREATE_ERROR_CODES,
  WORKER_GIT_BRANCH_RENAME_ERROR_CODES,
  WORKER_GIT_CHECKOUT_ERROR_CODES,
  WORKER_GIT_COMMIT_ERROR_CODES,
  WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_FETCH_ERROR_CODES,
  WORKER_GIT_MERGE_ERROR_CODES,
  WORKER_GIT_PULL_ERROR_CODES,
  WORKER_GIT_PUSH_ERROR_CODES,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type WorkerGitBranchCreateParams,
  type WorkerGitBranchCreateResult,
  type WorkerGitBranchRenameParams,
  type WorkerGitBranchRenameResult,
  type WorkerGitCheckoutParams,
  type WorkerGitCheckoutResult,
  type WorkerGitCheckoutScope,
  type WorkerGitCommitParams,
  type WorkerGitCommitResult,
  type WorkerGitFetchParams,
  type WorkerGitFetchResult,
  type WorkerGitMergeParams,
  type WorkerGitMergeResult,
  type WorkerGitOperationHandle,
  type WorkerGitPullParams,
  type WorkerGitPullResult,
  type WorkerGitPushParams,
  type WorkerGitWorktreeAddParams,
  type WorkerGitWorktreeAddResult,
  type WorkerGitActionCancelParams,
  type WorkerGitActionCancelResult,
  type WorkerGitCheckoutCleanParams,
  type WorkerGitCheckoutFileRevertParams,
  type WorkerGitCheckoutPathsRemoveParams,
  type WorkerGitCheckoutPathsRestoreParams,
  type WorkerGitCheckoutResetParams,
  type WorkerGitCheckoutSnapshotRestoreParams,
  type WorkerGitCheckoutTurnRefPersistParams,
  type WorkerGitPatchApplyParams,
  type WorkerGitPatchApplyResult,
  type WorkerGitRemoteAttachParams,
} from '@canopy/protocol/canopy-core';
import {
  GitCheckoutCreationError,
  parseGitActionOperationId,
} from '@canopy/core-runtime/node/git';
import { daemonGitRequestExecution } from './daemon-git-environment';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getActiveGitActionCancelSignal,
  requestGitActionCancellation,
} from '../ipc/git-action-cancellation';
import {
  evaluateLocalRouteTarget,
  resolveLocalRouteScope,
  resolveReadRoutePlatform,
  type ReadRouteLookups,
  type ReadRouteTarget,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import type {
  CallerLifetimeSender,
  ElectronDaemonCallerLifetime,
} from './electron-daemon-caller-lifetime';
import {
  coreCheckoutWriteCaller,
  pairedRevertRefused,
  windowRevertRefused,
} from './daemon-checkout-write-route';
import { isDaemonRoutableWindowSender } from './daemon-routable-caller';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  daemonUnreachableReason,
  electronDaemonRefusal,
} from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { WorkerGitWriteDispatcher } from './worker-git-adapter';
import {
  RoutedGitCommitError,
  runRoutedCommitPhases,
  type WorkerGitCommitPushDispatcher,
} from './worker-git-commit-push-adapter';
import type { WorkerGitMergeDispatcher } from './worker-git-merge-adapter';
import type { WorkerGitSyncDispatcher } from './worker-git-sync-adapter';

export type DaemonGitWriteOperation =
  | 'worker.git.checkout'
  | 'worker.git.branch.rename'
  | 'worker.git.fetch'
  | 'worker.git.pull'
  | 'worker.git.commit'
  | 'worker.git.push'
  | 'worker.git.merge'
  | 'worker.git.branch.create';

export const DAEMON_GIT_WRITE_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitWriteOperation>>
> = {
  darwin: new Set([
    'worker.git.checkout',
    'worker.git.branch.rename',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.commit',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
  win32: new Set([
    'worker.git.checkout',
    'worker.git.branch.rename',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.commit',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
  linux: new Set([
    'worker.git.checkout',
    'worker.git.branch.rename',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.commit',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
};

const NO_SELECTION: ReadonlySet<DaemonGitWriteOperation> = new Set();

export type DaemonGitLifecycleOperation = 'worker.git.worktree.add';

function withoutAddCommitRevision(
  params: WorkerGitWorktreeAddParams,
): WorkerGitWorktreeAddParams {
  const { revision, ...rest } = params;
  if (revision !== 5) return params;
  if (rest.expectedCheckoutName !== undefined) return { ...rest, revision: 3 };
  if (rest.startPoint !== undefined || rest.existingBranch !== undefined)
    return { ...rest, revision: 2 };
  return rest;
}

export const DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitLifecycleOperation>>
> = {
  darwin: new Set(['worker.git.worktree.add']),
  win32: new Set(['worker.git.worktree.add']),
  linux: new Set(['worker.git.worktree.add']),
};

const NO_LIFECYCLE_SELECTION: ReadonlySet<DaemonGitLifecycleOperation> =
  new Set();

export type DaemonGitCheckoutWriteOperation =
  | 'worker.git.checkout.file.revert'
  | 'worker.git.checkout.snapshot.restore'
  | 'worker.git.checkout.turnRef.persist'
  | 'worker.git.checkout.reset'
  | 'worker.git.checkout.clean'
  | 'worker.git.checkout.paths.restore'
  | 'worker.git.checkout.paths.remove'
  | 'worker.git.patch.apply'
  | 'worker.git.remote.attach'
  | 'worker.git.action.cancel';

export const DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitCheckoutWriteOperation>>
> = {
  darwin: new Set([
    'worker.git.checkout.file.revert',
    'worker.git.checkout.snapshot.restore',
    'worker.git.checkout.turnRef.persist',
    'worker.git.checkout.reset',
    'worker.git.checkout.clean',
    'worker.git.checkout.paths.restore',
    'worker.git.checkout.paths.remove',
    'worker.git.patch.apply',
    'worker.git.remote.attach',
    'worker.git.action.cancel',
  ]),
  win32: new Set([
    'worker.git.checkout.file.revert',
    'worker.git.checkout.snapshot.restore',
    'worker.git.checkout.turnRef.persist',
    'worker.git.checkout.reset',
    'worker.git.checkout.clean',
    'worker.git.checkout.paths.restore',
    'worker.git.checkout.paths.remove',
    'worker.git.patch.apply',
    'worker.git.remote.attach',
    'worker.git.action.cancel',
  ]),
  linux: new Set([
    'worker.git.checkout.file.revert',
    'worker.git.checkout.snapshot.restore',
    'worker.git.checkout.turnRef.persist',
    'worker.git.checkout.reset',
    'worker.git.checkout.clean',
    'worker.git.checkout.paths.restore',
    'worker.git.checkout.paths.remove',
    'worker.git.patch.apply',
    'worker.git.remote.attach',
    'worker.git.action.cancel',
  ]),
};

const NO_CHECKOUT_WRITE_SELECTION: ReadonlySet<DaemonGitCheckoutWriteOperation> =
  new Set();

export const DAEMON_GIT_LIFECYCLE_DEADLINE_MS = 10 * 60_000;

export function isWorktreeCreateGitCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    caller.principalId === 'core' &&
    caller.clientInstanceId === 'desktop-core-git' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null
  );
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

export interface DaemonGitWriteClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
}

export interface DaemonGitWriteRouteOptions {
  readonly reachable: () => boolean;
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
  readonly track: (pending: Promise<unknown>) => void;
  readonly lifecycleOwner: AbortSignal;
  readonly recovering: () => boolean;
}

export interface DaemonGitWriteRequest {
  readonly sender: CallerLifetimeSender & { readonly id: number };
  readonly mayCommit?: () => boolean;
}

type Send<Result> = (
  client: DaemonGitWriteClient,
  scope: WorkerGitCheckoutScope,
  signal: AbortSignal,
) => Promise<Result>;

export interface DaemonGitWriteRunOptions<Result> {
  readonly callerSignal?: AbortSignal;
  readonly idempotencyKey?: string;
  readonly minRevision?: number;
  readonly wrap?: (send: () => Promise<Result>) => Promise<Result>;
}

export interface DaemonGitWriteRoute {
  run<Result>(
    operation: DaemonGitWriteOperation,
    scope: WorkerGitCheckoutScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    send: Send<Result>,
    direct: () => Promise<Result>,
    runOptions?: DaemonGitWriteRunOptions<Result>,
  ): Promise<Result>;
  runForLifecycle(
    operation: DaemonGitLifecycleOperation,
    caller: CanopyCallerDescriptor,
    params: WorkerGitWorktreeAddParams,
    direct: () => Promise<WorkerGitWorktreeAddResult>,
  ): Promise<WorkerGitWorktreeAddResult>;
  revertCheckoutFile(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitCheckoutFileRevertParams,
  ): Promise<void>;
  attachRemote(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitRemoteAttachParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  cancelGitAction(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitActionCancelParams,
  ): Promise<WorkerGitActionCancelResult | null>;
  restoreCheckoutSnapshot(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutSnapshotRestoreParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  persistCheckoutTurnRef(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutTurnRefPersistParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  resetCheckout(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutResetParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  cleanCheckout(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutCleanParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  restoreCheckoutPaths(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutPathsRestoreParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  removeCheckoutPaths(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutPathsRemoveParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  applyCheckoutPatch(
    caller: CanopyCallerDescriptor,
    params: WorkerGitPatchApplyParams,
    direct: () => Promise<WorkerGitPatchApplyResult>,
    callerSignal?: AbortSignal,
  ): Promise<WorkerGitPatchApplyResult>;
}

function cancelled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The requesting window closed or reloaded.',
    retry: { kind: 'never' },
  });
}

function quitting(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The app is quitting.',
    retry: { kind: 'never' },
  });
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function leaseLapsed(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

function preSendOutage(error: unknown, authorityId?: string): boolean {
  return (
    daemonUnreachableReason(error) !== null ||
    leaseLapsed(error) ||
    (authorityId === undefined && !payloadOf(error))
  );
}

const outages = new WeakSet<object>();

export const isDaemonGitWriteOutage = (error: unknown): boolean =>
  outages.has(Object(error) as object);

function gitUnavailable(idempotencyKey?: string): CanopyOperationError {
  const keyed = idempotencyKey !== undefined;
  const error = classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't make the Git change because the background service is unavailable. Try again.",
      ...(keyed && { details: { idempotencyKey } }),
      retry: { kind: keyed ? 'same_idempotency_key' : 'same_request' },
    }),
    'external.background_service_unavailable',
  );
  outages.add(error);
  return markIpcOperationPayload(error, {
    ...error.payload,
    code: keyed
      ? 'worker.git.keyedWrite.daemonUnavailable'
      : 'worker.git.write.daemonUnavailable',
    details: { ...(keyed && { idempotencyKey }), effects: 'none' },
  });
}

function mayHaveCompleted(
  payload: CanopyErrorPayload | null | undefined,
  commit = false,
): CanopyOperationError {
  const facts = payload?.details;
  const key =
    facts !== null &&
    typeof facts === 'object' &&
    !Array.isArray(facts) &&
    typeof facts.idempotencyKey === 'string'
      ? facts.idempotencyKey
      : undefined;
  const details = key === undefined ? undefined : { idempotencyKey: key };
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The Git change may have completed. Check the repository before trying again.',
    ...(commit
      ? { details: { ...details, outcomeUnknown: true } }
      : details && { details }),
    retry: { kind: commit ? 'never' : 'same_idempotency_key' },
  });
  outages.add(error);
  return error;
}

function asCreationFailure(error: unknown): unknown {
  const payload = payloadOf(error);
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

const NON_INTERACTIVE_SIGNING_GUIDANCE =
  'Git commit signing failed. Daemon commits run non-interactively without askpass prompts; unlock your signing key or sign from a terminal.';

function asCommitFailure(error: unknown): unknown {
  const payload = payloadOf(error);
  const details = payload?.details;
  if (
    payload === null ||
    payload.kind !== 'internal' ||
    details === null ||
    typeof details !== 'object' ||
    Array.isArray(details) ||
    details.phase === 'stage' ||
    details.phase === 'precondition'
  )
    return error;
  const output =
    typeof details.commitOutput === 'string' &&
    details.commitOutput.trim().length > 0
      ? details.commitOutput.trim()
      : undefined;
  if (details.gitFailure === 'gpgFailed')
    return new CanopyOperationError(
      payload,
      new RoutedGitCommitError(
        output !== undefined
          ? `${NON_INTERACTIVE_SIGNING_GUIDANCE}\n\n${output}`
          : NON_INTERACTIVE_SIGNING_GUIDANCE,
        error,
      ),
    );
  if (output !== undefined)
    return new CanopyOperationError(
      payload,
      new RoutedGitCommitError(output, error),
    );
  return error;
}

const OPERATION_CODES: Readonly<
  Record<DaemonGitWriteOperation, ReadonlySet<string>>
> = {
  'worker.git.checkout': new Set(WORKER_GIT_CHECKOUT_ERROR_CODES),
  'worker.git.branch.create': new Set(WORKER_GIT_BRANCH_CREATE_ERROR_CODES),
  'worker.git.branch.rename': new Set(WORKER_GIT_BRANCH_RENAME_ERROR_CODES),
  'worker.git.fetch': new Set(WORKER_GIT_FETCH_ERROR_CODES),
  'worker.git.pull': new Set(WORKER_GIT_PULL_ERROR_CODES),
  'worker.git.commit': new Set(WORKER_GIT_COMMIT_ERROR_CODES),
  'worker.git.push': new Set(WORKER_GIT_PUSH_ERROR_CODES),
  'worker.git.merge': new Set(WORKER_GIT_MERGE_ERROR_CODES),
};

function isDaemonTerminalAnswer(
  operation: DaemonGitWriteOperation,
  payload: CanopyErrorPayload | null,
): boolean {
  if (payload === null || payload.retry.kind !== 'never') return false;
  if (
    payload.kind !== 'cancelled' &&
    payload.kind !== 'deadline_exceeded' &&
    payload.kind !== 'unavailable' &&
    payload.kind !== 'internal'
  ) {
    return true;
  }
  if (
    payload.code !== undefined &&
    OPERATION_CODES[operation].has(payload.code)
  ) {
    return true;
  }
  const details = payload.details;
  return (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    (details.outcomeUnknown === true ||
      typeof details.gitFailure === 'string' ||
      typeof details.exitCode === 'number' ||
      (details.stage === 'spawn' && typeof details.errno === 'string') ||
      typeof details.signal === 'string' ||
      details.phase === 'precondition' ||
      details.phase === 'stage' ||
      details.phase === 'commit')
  );
}

function translateRoutedWriteError(
  operation: DaemonGitWriteOperation,
  error: unknown,
  owner: AbortSignal,
  clientSignal: AbortSignal,
): never {
  const payload = payloadOf(error);
  if (
    payload?.retry.kind === 'same_idempotency_key' ||
    ((owner.aborted || clientSignal.aborted) &&
      !isDaemonTerminalAnswer(operation, payload))
  ) {
    throw mayHaveCompleted(payload, operation === 'worker.git.commit');
  }
  throw asOperationError(error);
}

function asOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload)
    : error;
}

export function createDaemonGitWriteRoute(
  options: DaemonGitWriteRouteOptions,
): DaemonGitWriteRoute {
  const platform = resolveReadRoutePlatform();
  const selectable =
    platform === null
      ? NO_SELECTION
      : DAEMON_GIT_WRITE_PRODUCTION_SELECTION[platform];
  const lookups = {
    workspaceType: options.workspaceType,
    resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
    excludedWorkspaceIds: EXCLUDED_WORKSPACES,
    routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
  };
  const windowRevertTarget = (
    scope: WorkerGitCheckoutScope,
  ): ReadRouteTarget | null => {
    if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return null;
    const resolved = options.resolveWorktreeTargetIds(
      scope.workspaceId,
      scope.worktreeId,
    );
    return resolved
      ? {
          shape: 'repository',
          workspaceId: resolved.projectId,
          worktreeId: resolved.worktreeId,
          ...(scope.repoId !== undefined && { repoId: scope.repoId }),
        }
      : null;
  };
  const unrouted = (workspaceId: string): boolean => {
    const type = options.workspaceType(workspaceId);
    return (
      EXCLUDED_WORKSPACES.has(workspaceId) ||
      type === null ||
      !ROUTED_WORKSPACE_TYPES.has(type)
    );
  };
  const fallBack = <Result>(direct: () => Promise<Result>): Promise<Result> => {
    if (!options.recovering()) return direct();
    logMainProcessWarn('Background service call refused in the app', {
      reason: 'held',
      hold: 'recovery',
    });
    return Promise.reject(electronDaemonRefusal());
  };
  const lifecycleSelectable =
    platform === null
      ? NO_LIFECYCLE_SELECTION
      : DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION[platform];

  const checkoutWriteSelectable =
    platform === null
      ? NO_CHECKOUT_WRITE_SELECTION
      : DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION[platform];

  const mapPostDispatchError = (
    error: unknown,
    owner: AbortSignal,
    clientSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): never => {
    const payload = payloadOf(error);
    if (
      callerSignal?.aborted === true &&
      !owner.aborted &&
      !clientSignal.aborted &&
      payload?.kind === 'cancelled'
    ) {
      throw new CanopyOperationError(payload);
    }
    if (
      payload?.retry.kind === 'same_idempotency_key' ||
      owner.aborted ||
      clientSignal.aborted
    ) {
      throw mayHaveCompleted(payload);
    }
    throw asOperationError(error);
  };

  async function runCoreCheckout<Result>(
    operation: DaemonGitCheckoutWriteOperation,
    scope: WorkerGitCheckoutScope,
    caller: CanopyCallerDescriptor,
    send: (
      client: DaemonGitWriteClient,
      mapped: WorkerGitCheckoutScope,
      signal: AbortSignal,
    ) => Promise<Result>,
    direct: () => Promise<Result>,
    callerSignal?: AbortSignal,
  ): Promise<Result> {
    if (
      !checkoutWriteSelectable.has(operation) ||
      !isWorktreeCreateGitCaller(caller)
    )
      return direct();
    if (unrouted(scope.workspaceId)) return direct();
    const owner = options.lifecycleOwner;
    if (owner.aborted) throw quitting();
    if (callerSignal?.aborted) throw canopyCancelledError();
    if (!options.reachable()) throw gitUnavailable();
    let client: DaemonGitWriteClient;
    let authorityId: string | undefined;
    try {
      ({ authorityId } = await options.hostContext());
      ({ client } = await options
        .connections()
        .get({ ...caller, authorityId }, owner));
    } catch (error) {
      if (owner.aborted) throw quitting();
      if (callerSignal?.aborted) throw canopyCancelledError();
      if (preSendOutage(error, authorityId)) throw gitUnavailable();
      throw error;
    }
    if (owner.aborted) throw quitting();
    if (callerSignal?.aborted) throw canopyCancelledError();
    if (!client.manifest.has('operations', operation)) return fallBack(direct);
    if (client.signal.aborted) throw gitUnavailable();
    const mapped: WorkerGitCheckoutScope = { ...scope, authorityId };
    const signal = callerSignal
      ? AbortSignal.any([owner, client.signal, callerSignal])
      : AbortSignal.any([owner, client.signal]);
    const pending = send(client, mapped, signal).catch((error: unknown) => {
      if (leaseLapsed(error)) throw gitUnavailable();
      return mapPostDispatchError(error, owner, client.signal, callerSignal);
    });
    options.track(pending);
    return pending;
  }

  async function dispatchForWindow<Result>(
    operation: DaemonGitWriteOperation | 'worker.git.remote.attach',
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest,
    direct: () => Promise<Result>,
    invoke: (
      client: DaemonGitWriteClient,
      authorityId: string,
      signal: AbortSignal,
    ) => Promise<Result>,
    runOptions?: DaemonGitWriteRunOptions<Result>,
  ): Promise<Result> {
    const owner = options.lifetime.ownerFor(request.sender);
    const callerSignal = runOptions?.callerSignal;
    if (callerSignal?.aborted) throw canopyCancelledError();
    let client: DaemonGitWriteClient;
    const key = runOptions?.idempotencyKey;
    if (!options.reachable())
      throw owner.aborted ? cancelled() : gitUnavailable(key);
    let authorityId: string | undefined;
    try {
      ({ authorityId } = await options.hostContext());
      ({ client } = await options
        .connections()
        .get({ ...caller, authorityId }, owner));
    } catch (error) {
      if (owner.aborted) throw cancelled();
      if (callerSignal?.aborted) throw canopyCancelledError();
      if (preSendOutage(error, authorityId)) throw gitUnavailable(key);
      throw error;
    }
    if (owner.aborted) throw cancelled();
    if (callerSignal?.aborted) throw canopyCancelledError();
    if (
      !client.manifest.has('operations', operation) ||
      (runOptions?.minRevision !== undefined &&
        (client.manifest.schemaRevisions?.get(operation) ?? 1) <
          runOptions.minRevision)
    )
      return fallBack(direct);
    const signal = callerSignal
      ? AbortSignal.any([owner, client.signal, callerSignal])
      : AbortSignal.any([owner, client.signal]);
    const sendToDaemon = (): Promise<Result> => {
      if (owner.aborted) return Promise.reject(cancelled());
      if (callerSignal?.aborted) return Promise.reject(canopyCancelledError());
      if (client.signal.aborted || !options.reachable())
        return Promise.reject(gitUnavailable(key));
      const pending = invoke(client, authorityId, signal).catch(
        (error: unknown) => {
          if (leaseLapsed(error)) throw gitUnavailable(key);
          return operation === 'worker.git.remote.attach' ||
            (callerSignal?.aborted && !owner.aborted && !client.signal.aborted)
            ? mapPostDispatchError(error, owner, client.signal, callerSignal)
            : translateRoutedWriteError(operation, error, owner, client.signal);
        },
      );
      options.track(pending);
      return pending;
    };
    return runOptions?.wrap ? runOptions.wrap(sendToDaemon) : sendToDaemon();
  }

  function evaluateWindowTarget(
    operation: DaemonGitWriteOperation,
    scope: WorkerGitCheckoutScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
  ): ReturnType<typeof evaluateLocalRouteTarget> {
    if (!request || !selectable.has(operation)) return null;
    if (!isDaemonRoutableWindowSender(caller, request.sender.id)) return null;
    return evaluateLocalRouteTarget({
      shape: 'repository',
      scope,
      caller,
      senderId: request.sender.id,
      lookups,
    });
  }

  return {
    async run(operation, scope, caller, request, send, direct, runOptions) {
      const target = evaluateWindowTarget(operation, scope, caller, request);
      if (
        !request ||
        target?.shape !== 'repository' ||
        target.worktreeId === undefined
      )
        return direct();
      const { workspaceId, worktreeId, repoId } = target;
      return dispatchForWindow(
        operation,
        caller,
        request,
        direct,
        (client, authorityId, signal) =>
          send(
            client,
            {
              workspaceId,
              worktreeId,
              ...(repoId !== undefined && { repoId }),
              authorityId,
            },
            signal,
          ),
        runOptions,
      );
    },
    async runForLifecycle(operation, caller, params, direct) {
      if (
        !lifecycleSelectable.has(operation) ||
        !isWorktreeCreateGitCaller(caller)
      )
        return direct();
      const { scope } = params;
      if (scope.worktreeId === undefined || unrouted(scope.workspaceId))
        return direct();
      const owner = options.lifecycleOwner;
      if (owner.aborted) throw quitting();
      let client: DaemonGitWriteClient;
      let authorityId: string;
      try {
        ({ authorityId } = await options.hostContext());
        ({ client } = await options
          .connections()
          .get({ ...caller, authorityId }, owner));
      } catch (error) {
        if (owner.aborted) throw quitting();
        if (daemonUnreachableReason(error) !== null) return fallBack(direct);
        throw error;
      }
      if (owner.aborted) throw quitting();
      const advertised = client.manifest.schemaRevisions?.get(operation) ?? 1;
      const sent = advertised < 5 ? withoutAddCommitRevision(params) : params;
      if (
        !client.manifest.has('operations', operation) ||
        (sent.revision !== undefined && advertised < sent.revision)
      )
        return fallBack(direct);
      const signal = AbortSignal.any([owner, client.signal]);
      const pending = client
        .instruction(
          'worker.git.worktree.add',
          { ...sent, scope: { ...scope, authorityId } },
          {
            signal,
            metadata: {
              deadlineAt: new Date(
                Date.now() + DAEMON_GIT_LIFECYCLE_DEADLINE_MS,
              ).toISOString(),
            },
            execution: daemonGitRequestExecution('repository-write'),
          },
        )
        .then(
          (result): WorkerGitWorktreeAddResult => result,
          (error: unknown) => {
            if (owner.aborted || client.signal.aborted)
              throw mayHaveCompleted(undefined);
            if (payloadOf(error)?.retry.kind === 'same_idempotency_key')
              throw mayHaveCompleted(undefined);
            throw asOperationError(error);
          },
        );
      options.track(pending);
      return pending;
    },
    async revertCheckoutFile(caller, request, params) {
      const operation = 'worker.git.checkout.file.revert' as const;
      const bridge = remoteBridgeOfCaller(caller);
      const refuse = (): Promise<void> =>
        Promise.reject(
          bridge === null ? windowRevertRefused() : pairedRevertRefused(),
        );
      if (
        !request ||
        !checkoutWriteSelectable.has(operation) ||
        (bridge === null
          ? !isDaemonRoutableWindowSender(caller, request.sender.id)
          : bridge.bridgeId !== request.sender.id)
      )
        return refuse();
      if (
        bridge === null &&
        params.scope.workspaceId === APP_ADVISOR_PROJECT_ID
      )
        throw canopyCapabilityUnavailableError(
          "The default Bot's files can't be reverted here yet.",
        );
      const target =
        bridge === null
          ? windowRevertTarget(params.scope)
          : resolveLocalRouteScope({
              shape: 'repository',
              scope: params.scope,
              lookups,
            });
      if (target === null) return refuse();
      const mayCommit = request.mayCommit;
      const session = bridge === null ? undefined : options.lifecycleOwner;
      if (
        target.shape !== 'repository' ||
        target.worktreeId === undefined ||
        (bridge !== null && mayCommit === undefined)
      )
        return refuse();
      const owner = options.lifetime.ownerFor(request.sender);
      if (bridge === null && !options.reachable())
        throw owner.aborted ? cancelled() : gitUnavailable();
      let client: DaemonGitWriteClient;
      let authorityId: string | undefined;
      try {
        ({ authorityId } = await options.hostContext());
        ({ client } = await options.connections().get(
          {
            ...(bridge === null ? caller : coreCheckoutWriteCaller),
            authorityId,
          },
          session ?? owner,
        ));
      } catch (error) {
        if (owner.aborted) throw cancelled();
        if (bridge === null && preSendOutage(error, authorityId))
          throw gitUnavailable();
        if (daemonUnreachableReason(error) !== null) return fallBack(refuse);
        throw error;
      }
      if (owner.aborted) throw cancelled();
      if (
        !client.manifest.has('operations', operation) ||
        (bridge !== null &&
          (client.manifest.schemaRevisions?.get(operation) ?? 1) <
            WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION)
      )
        return fallBack(refuse);
      if (bridge === null && client.signal.aborted) throw gitUnavailable();
      if (bridge !== null && mayCommit?.() !== true) return refuse();
      const mapped: WorkerGitCheckoutScope = {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
        ...(target.repoId !== undefined && { repoId: target.repoId }),
        authorityId,
      };
      const signal = AbortSignal.any([
        owner,
        client.signal,
        ...(session ? [session] : []),
      ]);
      const pending = client
        .instruction(
          'worker.git.checkout.file.revert',
          {
            ...params,
            scope: mapped,
            ...(bridge !== null && {
              origin: {
                kind: 'remoteDevice' as const,
                deviceId: bridge.controllerDeviceId,
                clientInstanceId: caller.clientInstanceId,
              },
            }),
          },
          {
            signal,
            execution: daemonGitRequestExecution('repository-write'),
          },
        )
        .then(
          () => undefined,
          (error: unknown) => {
            if (bridge === null && leaseLapsed(error)) throw gitUnavailable();
            return mapPostDispatchError(error, owner, client.signal);
          },
        );
      options.track(pending);
      return pending;
    },
    async attachRemote(caller, request, params, direct) {
      const operation = 'worker.git.remote.attach' as const;
      if (
        !request ||
        !checkoutWriteSelectable.has(operation) ||
        !isDaemonRoutableWindowSender(caller, request.sender.id)
      )
        return direct();
      if (unrouted(params.scope.workspaceId)) return direct();
      return dispatchForWindow(
        operation,
        caller,
        request,
        direct,
        (client, authorityId, signal) =>
          client
            .instruction(
              'worker.git.remote.attach',
              { ...params, scope: { ...params.scope, authorityId } },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
      );
    },
    async cancelGitAction(caller, request, params) {
      const operation = 'worker.git.action.cancel' as const;
      if (
        !request ||
        !checkoutWriteSelectable.has(operation) ||
        !isDaemonRoutableWindowSender(caller, request.sender.id)
      )
        return null;
      const target = evaluateLocalRouteTarget({
        shape: 'repository',
        scope: params.scope,
        caller,
        senderId: request.sender.id,
        lookups,
      });
      if (target?.shape !== 'repository' || target.worktreeId === undefined)
        return null;
      const owner = options.lifetime.ownerFor(request.sender);
      let client: DaemonGitWriteClient;
      let authorityId: string;
      try {
        ({ authorityId } = await options.hostContext());
        ({ client } = await options
          .connections()
          .get({ ...caller, authorityId }, owner));
      } catch (error) {
        if (owner.aborted) return null;
        if (daemonUnreachableReason(error) !== null) return null;
        throw error;
      }
      if (owner.aborted) return null;
      if (!client.manifest.has('operations', operation)) return null;
      const localResult = requestGitActionCancellation({
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
        operationId: params.operationId,
      });
      const signal = AbortSignal.any([owner, client.signal]);
      const pending = client.instruction(
        'worker.git.action.cancel',
        {
          scope: {
            workspaceId: target.workspaceId,
            worktreeId: target.worktreeId,
            ...(target.repoId !== undefined && { repoId: target.repoId }),
            authorityId,
          },
          operationId: params.operationId,
        },
        { signal },
      );
      options.track(pending);
      if (localResult.accepted) {
        pending.catch(() => undefined);
        return localResult;
      }
      return pending;
    },
    restoreCheckoutSnapshot(caller, params, direct) {
      return runCoreCheckout(
        'worker.git.checkout.snapshot.restore',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.snapshot.restore',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
      );
    },
    persistCheckoutTurnRef(caller, params, direct) {
      return runCoreCheckout(
        'worker.git.checkout.turnRef.persist',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.turnRef.persist',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
      );
    },
    resetCheckout(caller, params, direct, callerSignal) {
      return runCoreCheckout(
        'worker.git.checkout.reset',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.reset',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
        callerSignal,
      );
    },
    cleanCheckout(caller, params, direct, callerSignal) {
      return runCoreCheckout(
        'worker.git.checkout.clean',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.clean',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
        callerSignal,
      );
    },
    restoreCheckoutPaths(caller, params, direct, callerSignal) {
      return runCoreCheckout(
        'worker.git.checkout.paths.restore',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.paths.restore',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
        callerSignal,
      );
    },
    removeCheckoutPaths(caller, params, direct, callerSignal) {
      return runCoreCheckout(
        'worker.git.checkout.paths.remove',
        params.scope,
        caller,
        (client, scope, signal) =>
          client
            .instruction(
              'worker.git.checkout.paths.remove',
              { ...params, scope },
              {
                signal,
                execution: daemonGitRequestExecution('repository-write'),
              },
            )
            .then(() => undefined),
        direct,
        callerSignal,
      );
    },
    applyCheckoutPatch(caller, params, direct, callerSignal) {
      return runCoreCheckout(
        'worker.git.patch.apply',
        params.scope,
        caller,
        (client, scope, signal) =>
          client.instruction(
            'worker.git.patch.apply',
            { ...params, scope },
            {
              signal,
              execution: daemonGitRequestExecution('repository-write'),
            },
          ),
        direct,
        callerSignal,
      );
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

export type DesktopGitWriteDispatcher = WorkerGitWriteDispatcher &
  WorkerGitSyncDispatcher &
  WorkerGitCommitPushDispatcher &
  WorkerGitMergeDispatcher;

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
  ): Promise<WorkerGitCommitResult>;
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
    | WorkerGitFetchResult
    | WorkerGitPullResult
    | WorkerGitCommitResult
    | WorkerGitOperationHandle
    | WorkerGitMergeResult
  > {
    const { route, direct, request } = this;
    const [name, params, options] = args;
    const call = (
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
    const withLocalSignal = (
      scope: { readonly workspaceId: string; readonly worktreeId?: string },
      options: CanopyInstructionOptions,
    ): AbortSignal | undefined => {
      const dispatchId = options.metadata?.dispatchId;
      if (!dispatchId || scope.worktreeId === undefined) return options.signal;
      const operationId = parseGitActionOperationId(dispatchId);
      const localSig = getActiveGitActionCancelSignal(
        scope.workspaceId,
        scope.worktreeId,
        operationId,
      );
      if (!localSig) return options.signal;
      if (!options.signal) return localSig;
      return AbortSignal.any([options.signal, localSig]);
    };
    switch (name) {
      case 'worker.git.checkout': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.checkout',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
      case 'worker.git.branch.create': {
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
                call(signal),
              )
              .catch((error: unknown) => {
                throw asCreationFailure(error);
              }),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
      case 'worker.git.branch.rename': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.branch.rename',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
      case 'worker.git.fetch': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.fetch',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
      case 'worker.git.pull': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.pull',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
      case 'worker.git.commit': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client
              .instruction(
                'worker.git.commit',
                {
                  ...params,
                  scope,
                  revision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
                },
                call(signal),
              )
              .catch((error: unknown) => {
                throw asCommitFailure(error);
              }),
          () => direct.instruction(name, params, options),
          {
            idempotencyKey: options.metadata?.idempotencyKey,
            minRevision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
            wrap: runRoutedCommitPhases,
          },
        );
      }
      case 'worker.git.push': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.push',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          {
            callerSignal: withLocalSignal(params.scope, options),
            idempotencyKey: options.metadata?.idempotencyKey,
          },
        );
      }
      case 'worker.git.merge': {
        return route.run(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.merge',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
          { callerSignal: withLocalSignal(params.scope, options) },
        );
      }
    }
  }
}
