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
  WORKER_GIT_BRANCH_DELETE_ERROR_CODES,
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
  type WorkerGitBranchDeleteParams,
  type WorkerGitBranchDeleteResult,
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
  type WorkerGitRecordedRepositoryScope,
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

/** The Git writes this route may send to the daemon (CAN-4731). */
export type DaemonGitWriteOperation =
  | 'worker.git.checkout'
  | 'worker.git.branch.rename'
  | 'worker.git.branch.delete'
  | 'worker.git.fetch'
  | 'worker.git.pull'
  | 'worker.git.commit'
  | 'worker.git.push'
  | 'worker.git.merge'
  | 'worker.git.branch.create';

/**
 * Per-platform production selection (CAN-4731). On Windows (CAN-9905) the
 * daemon's Git write host (core-platform git-write/host.ts) runs with Windows
 * paths, null device and environment, and main is the launching desktop's
 * proven peer (CAN-5771 D19), so every write is routed there too. Fetch, pull
 * and push contact the remote, and checkout, branch create and merge write
 * file content, which can run a Git LFS smudge that downloads; either may
 * need a Git Credential Manager sign-in, which GCM gets by prompting. The
 * request's write environment asks for it (`GCM_INTERACTIVE=auto`, see
 * daemon-git-environment.ts), and only on Windows, only for this proven
 * peer's requests (no other caller holds `worker.git.write`) and never for a
 * bounded command, the daemon runs Git without `GCM_INTERACTIVE`, as main
 * does, so GCM may show its own sign-in window unless the user's
 * `credential.interactive` turns it off; Git's terminal prompt stays off. A failed or declined sign-in fails the write
 * with `gitFailure: 'authFailed'`, as it does in process.
 * Push is routed: with no GitHub credential in the daemon's vault it pushes
 * with the request's token-free environment, as main does. The daemon's
 * fence admits a merge or branch delete against every recorded worktree of
 * its workspace, including the one its base branch is checked out in. Branch
 * delete is routed with its recorded repository scope (no worktreeId), and
 * refuses checked-out and protected branches before Git runs. Commit is
 * routed at revision 2 (CAN-6093) so the daemon returns the new headSha;
 * daemons that do not advertise revision 2 keep the in-process path. A failed
 * local commit carries a bounded `details.commitOutput` excerpt alongside its
 * `gitFailure` details (CAN-7113) because `commit-message` runs locally with
 * the caller's token-free environment and no vault lease, so the pre-commit
 * failure hook and user-facing error keep the hook's diagnostic text on every
 * host; a commit whose outcome is unknown skips that hook. Branch create is routed: its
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
    'worker.git.branch.delete',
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
    'worker.git.branch.delete',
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
    'worker.git.branch.delete',
    'worker.git.fetch',
    'worker.git.pull',
    'worker.git.commit',
    'worker.git.push',
    'worker.git.merge',
    'worker.git.branch.create',
  ]),
};

const NO_SELECTION: ReadonlySet<DaemonGitWriteOperation> = new Set();

/** The Git write main's own worktree lifecycle may send to the daemon (CAN-9221). */
export type DaemonGitLifecycleOperation = 'worker.git.worktree.add';

/**
 * A revision 5 add (CAN-10710) as the lowest revision its fields need, for a
 * daemon that doesn't serve the made branch's commit: 3 for an expected
 * checkout name, 2 for a mode, else none. Any other add is unchanged.
 */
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

/**
 * Worktree create's add (CAN-9221). On Windows (CAN-9905) the add's origin
 * fetch may show Git Credential Manager's sign-in, as main's in-process fetch
 * does, and a failed or declined sign-in fails the add (`authFailed`) rather
 * than adding from a stale base. Remove, prune and a source-change add stay
 * in process: their callers are windows or relays, which must not act with
 * main's identity.
 */
export const DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonGitLifecycleOperation>>
> = {
  darwin: new Set(['worker.git.worktree.add']),
  win32: new Set(['worker.git.worktree.add']),
  linux: new Set(['worker.git.worktree.add']),
};

const NO_LIFECYCLE_SELECTION: ReadonlySet<DaemonGitLifecycleOperation> =
  new Set();

/**
 * Remaining checkout/remote Git writes and action cancellation served on the
 * daemon (CAN-9912; Windows CAN-9905).
 */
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

/**
 * Per-platform production selection for the remaining checkout/remote Git
 * writes and action cancellation (CAN-9912), the same on every platform.
 * On Windows (CAN-9905) remote attach (which pulls and pushes) and the
 * content writes (file revert, snapshot restore, reset, paths restore, patch
 * apply, whose Git LFS smudge may download) may show Git Credential
 * Manager's sign-in, as for {@link DAEMON_GIT_WRITE_PRODUCTION_SELECTION}.
 * Cancellation cancels the local scope first, so an in-process write is
 * still cancelled.
 */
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

/** How long a routed lifecycle add may take, waits included. */
export const DAEMON_GIT_LIFECYCLE_DEADLINE_MS = 10 * 60_000;

/**
 * Worktree create's own Git caller: main's core principal on this desktop's
 * authority, never a window, relay or bridge (CAN-9221).
 */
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

// The daemon's recorded checkout resolver serves workspace worktrees; cowork
// homes stay in process, as for the Git reads.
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
  /**
   * Refuse pre-send outages for the selected window Git writes. Main's own
   * checkout writes and a window's file revert always refuse them (CAN-9912).
   */
  readonly failClosed?: boolean;
  /** False while desktop health has latched a daemon outage. */
  readonly reachable?: () => boolean;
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
  /**
   * Main's runtime-wide lifecycle owner: aborted once when the app quits or
   * exits fatally, so an unsent lifecycle write is never sent (CAN-9221).
   */
  readonly lifecycleOwner?: AbortSignal;
  /**
   * Whether W5 recovery holds the data root (CAN-9912): a routed write then
   * refuses instead of falling back in process.
   */
  readonly recovering?: () => boolean;
  /** Test-only selection; production uses {@link DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION}. */
  readonly lifecycleSelectable?: ReadonlySet<DaemonGitLifecycleOperation>;
  /** Test-only selection; production uses {@link DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION}. */
  readonly checkoutWriteSelectable?: ReadonlySet<DaemonGitCheckoutWriteOperation>;
  readonly now?: () => number;
}

/** The trusted IPC sender a window's Git write arrived on. */
export interface DaemonGitWriteRequest {
  readonly sender: CallerLifetimeSender & { readonly id: number };
  /**
   * A paired controller's bridge only: whether its session may still commit
   * (remoteBridgeCommitGuard), checked again right before the send (CAN-9912).
   */
  readonly mayCommit?: () => boolean;
}

/** How one routed call reaches the daemon client, with its mapped scope. */
type Send<Result> = (
  client: DaemonGitWriteClient,
  scope: WorkerGitCheckoutScope,
  signal: AbortSignal,
) => Promise<Result>;

/** How one routed repository-scoped call reaches the daemon client. */
type SendRepository<Result> = (
  client: DaemonGitWriteClient,
  scope: WorkerGitRecordedRepositoryScope,
  signal: AbortSignal,
) => Promise<Result>;

/** Extra per-call guards and wrapping for one routed Git write. */
export interface DaemonGitWriteRunOptions<Result> {
  readonly callerSignal?: AbortSignal;
  /** Key of a commit or push that the daemon has not yet admitted. */
  readonly idempotencyKey?: string;
  /** Minimum schema revision the daemon must advertise for this operation. */
  readonly minRevision?: number;
  /** Optional host-side wrapper invoked once the daemon dispatch is selected. */
  readonly wrap?: (send: () => Promise<Result>) => Promise<Result>;
}

export interface DaemonGitWriteRoute {
  /**
   * Runs `operation` on the daemon when it is selected on this platform, the
   * caller is the requesting window's, the scope names a routed worktree and
   * the daemon offers the operation on this caller's connection; otherwise
   * runs `direct`. With failClosed, a selected window's pre-send outage
   * refuses the write without invoking either path. It decides before any dispatch and never falls back after
   * one: a lost answer is refused as "may have completed".
   */
  run<Result>(
    operation: Exclude<DaemonGitWriteOperation, 'worker.git.branch.delete'>,
    scope: WorkerGitCheckoutScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    send: Send<Result>,
    direct: () => Promise<Result>,
    runOptions?: DaemonGitWriteRunOptions<Result>,
  ): Promise<Result>;
  /**
   * Runs a repository-scoped Git write (`worker.git.branch.delete`, which
   * names no worktree) on the daemon when selected on this platform, the
   * caller is the requesting window's, the scope names a routed workspace
   * repository and the daemon offers the operation; otherwise runs `direct`.
   * Decides before dispatch and never falls back after one.
   */
  runRepository<Result>(
    operation: 'worker.git.branch.delete',
    scope: WorkerGitRecordedRepositoryScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    send: SendRepository<Result>,
    direct: () => Promise<Result>,
  ): Promise<Result>;
  /**
   * Runs worktree create's add on the daemon when it is selected on this
   * platform, the caller is create's own, the scope names a routed workspace
   * and main's own peer connection offers it; otherwise runs `direct`
   * (CAN-9221). It decides before any dispatch and never falls back after
   * one: a lost answer is refused as "may have completed".
   */
  runForLifecycle(
    operation: DaemonGitLifecycleOperation,
    caller: CanopyCallerDescriptor,
    params: WorkerGitWorktreeAddParams,
    direct: () => Promise<WorkerGitWorktreeAddResult>,
  ): Promise<WorkerGitWorktreeAddResult>;
  /** Window-initiated checkout file revert (CAN-9912). */
  revertCheckoutFile(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitCheckoutFileRevertParams,
  ): Promise<void>;
  /** Window-initiated workspace reference remote attach (CAN-9912). */
  attachRemote(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitRemoteAttachParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  /** Window-initiated daemon Git action cancellation (CAN-9912). */
  cancelGitAction(
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
    params: WorkerGitActionCancelParams,
  ): Promise<WorkerGitActionCancelResult | null>;
  /** Core-initiated snapshot restore (CAN-9912). */
  restoreCheckoutSnapshot(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutSnapshotRestoreParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  /** Core-initiated turn-diff ref persistence (CAN-9912). */
  persistCheckoutTurnRef(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutTurnRefPersistParams,
    direct: () => Promise<void>,
  ): Promise<void>;
  /** Core-initiated checkout hard reset (CAN-9912). */
  resetCheckout(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutResetParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  /** Core-initiated checkout clean (CAN-9912). */
  cleanCheckout(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutCleanParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  /** Core-initiated path restore from ref (CAN-9912). */
  restoreCheckoutPaths(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutPathsRestoreParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  /** Core-initiated path removal (CAN-9912). */
  removeCheckoutPaths(
    caller: CanopyCallerDescriptor,
    params: WorkerGitCheckoutPathsRemoveParams,
    direct: () => Promise<void>,
    callerSignal?: AbortSignal,
  ): Promise<void>;
  /** Core-initiated unified patch apply (CAN-9912). */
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

/** Only an unfenced lease refusal proves the daemon never admitted the write. */
function leaseLapsed(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

/**
 * A pre-send daemon outage a fail-closed write refuses (#13649): unreachable,
 * a lapsed lease, or host setup that failed untagged before any authority.
 */
function preSendOutage(error: unknown, authorityId?: string): boolean {
  return (
    daemonUnreachableReason(error) !== null ||
    leaseLapsed(error) ||
    (authorityId === undefined && !payloadOf(error))
  );
}

/** Route outages and lost replies: the window's caller runs no local Git after them. */
const outages = new WeakSet<object>();

export const isDaemonGitWriteOutage = (error: unknown): boolean =>
  outages.has(Object(error) as object);

/**
 * Nothing was sent. The payload stays code-free; the IPC marker presents it as
 * the background-service outage it is, never a defect.
 */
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
  // A commit has no keyed receipt until CAN-4733. Replaying could commit twice.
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

/**
 * A routed create's partial failure, the typed creationIncomplete with its
 * state summary, as the in-process host error it stands for (CAN-4731), so
 * worktree:create-branch answers it exactly as in process.
 */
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

/**
 * A routed commit failure carrying a bounded `details.commitOutput` excerpt
 * (or `gpgFailed` signing classification), wrapped with a
 * `RoutedGitCommitError` runtime cause (CAN-4731) so the desktop pre-commit
 * failure hook and user-facing error surface the hook's diagnostic output just
 * like the in-process commit path.
 */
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

/** Per-operation protocol error codes declared by each routed Git write. */
const OPERATION_CODES: Readonly<
  Record<DaemonGitWriteOperation, ReadonlySet<string>>
> = {
  'worker.git.checkout': new Set(WORKER_GIT_CHECKOUT_ERROR_CODES),
  'worker.git.branch.create': new Set(WORKER_GIT_BRANCH_CREATE_ERROR_CODES),
  'worker.git.branch.rename': new Set(WORKER_GIT_BRANCH_RENAME_ERROR_CODES),
  'worker.git.branch.delete': new Set(WORKER_GIT_BRANCH_DELETE_ERROR_CODES),
  'worker.git.fetch': new Set(WORKER_GIT_FETCH_ERROR_CODES),
  'worker.git.pull': new Set(WORKER_GIT_PULL_ERROR_CODES),
  'worker.git.commit': new Set(WORKER_GIT_COMMIT_ERROR_CODES),
  'worker.git.push': new Set(WORKER_GIT_PUSH_ERROR_CODES),
  'worker.git.merge': new Set(WORKER_GIT_MERGE_ERROR_CODES),
};

/**
 * Whether `payload` is a daemon-originated terminal answer (a domain refusal
 * or a Git-write / outcome-unknown answer carrying a declared operation error
 * code or daemon facts) rather than a client-local abort, deadline, or
 * connection-drop error (`@canopy/core-client` emits `cancelled` / `internal` /
 * `unavailable` with `retry: { kind: 'never' }` and no declared operation code
 * or daemon details when a signal aborts or the socket closes).
 */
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
  // Preserve genuine daemon-originated terminal answers (definite refusals,
  // Git write failures, or terminal `details.outcomeUnknown: true` answers)
  // even if the window closed as the reply arrived. Client-local aborts,
  // transport drops (`cancelled`/`internal`/`unavailable` with no declared
  // operation code or daemon details), non-Canopy errors alongside an abort,
  // and `same_idempotency_key` lost replies all report `mayHaveCompleted`
  // because the write may already have landed.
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
  /**
   * The in-process path once a routed write reached for the daemon. W5
   * recovery owns the data root, so it refuses meanwhile (CAN-9912).
   */
  const lookups = {
    workspaceType: options.workspaceType,
    resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
    excludedWorkspaceIds: EXCLUDED_WORKSPACES,
    routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
  };
  /**
   * CAN-9912 L6 revert-file Q2 (Ruling 13:58): a window revert goes to the
   * daemon for every home it may serve. Code-review and plan-explore map to
   * the worktree they borrow, and an unregistered borrow is refused; Cowork,
   * custom Bot and unregistered workspaces go as named, for the daemon's
   * records to serve or refuse. The shared-container viewer stays refused.
   */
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
  /** A workspace whose Git writes stay in process. */
  const unrouted = (workspaceId: string): boolean => {
    const type = options.workspaceType(workspaceId);
    return (
      EXCLUDED_WORKSPACES.has(workspaceId) ||
      type === null ||
      !ROUTED_WORKSPACE_TYPES.has(type)
    );
  };
  const fallBack = <Result>(direct: () => Promise<Result>): Promise<Result> =>
    options.recovering?.() === true
      ? Promise.reject(electronDaemonRefusal())
      : direct();
  const lifecycleSelectable =
    options.lifecycleSelectable ??
    (platform === null
      ? NO_LIFECYCLE_SELECTION
      : DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION[platform]);

  const checkoutWriteSelectable =
    options.checkoutWriteSelectable ??
    (platform === null
      ? NO_CHECKOUT_WRITE_SELECTION
      : DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION[platform]);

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
    if (owner === undefined) return direct();
    if (owner.aborted) throw quitting();
    if (callerSignal?.aborted) throw canopyCancelledError();
    // CAN-9912 Ruling 18:32: main's own checkout writes refuse a daemon
    // outage before the send, as window writes do (#13649); never in process.
    if (options.reachable?.() === false) throw gitUnavailable();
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
    options.track?.(pending);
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
    // Bound once, before any await, so a reload cannot pass the request on.
    const owner = options.lifetime.ownerFor(request.sender);
    const callerSignal = runOptions?.callerSignal;
    if (callerSignal?.aborted) throw canopyCancelledError();
    let client: DaemonGitWriteClient;
    const key = runOptions?.idempotencyKey;
    if (options.failClosed && options.reachable?.() === false)
      throw owner.aborted ? cancelled() : gitUnavailable(key);
    // Host preparation precedes the connection service and can fail untagged.
    let authorityId: string | undefined;
    try {
      ({ authorityId } = await options.hostContext());
      ({ client } = await options
        .connections()
        .get({ ...caller, authorityId }, owner));
    } catch (error) {
      if (owner.aborted) throw cancelled();
      if (callerSignal?.aborted) throw canopyCancelledError();
      if (options.failClosed && preSendOutage(error, authorityId))
        throw gitUnavailable(key);
      if (daemonUnreachableReason(error) !== null) return fallBack(direct);
      throw error;
    }
    if (owner.aborted) throw cancelled();
    if (callerSignal?.aborted) throw canopyCancelledError();
    // A daemon that holds no Git write grant for this peer, such as one
    // this app attached to but did not launch, advertises none; a daemon
    // that does not advertise a required schema revision keeps direct.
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
      // Recheck right before dispatch: a wrap (such as runRoutedCommitPhases's
      // phases.stage) may await before calling sendToDaemon, so a window that
      // closed in that gap sent nothing and must cancel rather than report
      // mayHaveCompleted.
      if (owner.aborted) return Promise.reject(cancelled());
      if (callerSignal?.aborted) return Promise.reject(canopyCancelledError());
      if (
        options.failClosed &&
        (client.signal.aborted || options.reachable?.() === false)
      )
        return Promise.reject(gitUnavailable(key));
      const pending = invoke(client, authorityId, signal).catch(
        (error: unknown) => {
          if (options.failClosed && leaseLapsed(error))
            throw gitUnavailable(key);
          return operation === 'worker.git.remote.attach' ||
            (callerSignal?.aborted && !owner.aborted && !client.signal.aborted)
            ? mapPostDispatchError(error, owner, client.signal, callerSignal)
            : translateRoutedWriteError(operation, error, owner, client.signal);
        },
      );
      // Track only the daemon RPC itself so app-quit drains wait on the
      // in-flight write, never on host-side phase callbacks or awaited hooks.
      options.track?.(pending);
      return pending;
    };
    return runOptions?.wrap ? runOptions.wrap(sendToDaemon) : sendToDaemon();
  }

  function evaluateWindowTarget(
    operation: DaemonGitWriteOperation,
    scope: WorkerGitCheckoutScope | WorkerGitRecordedRepositoryScope,
    caller: CanopyCallerDescriptor,
    request: DaemonGitWriteRequest | undefined,
  ): ReturnType<typeof evaluateLocalRouteTarget> {
    if (!request || !selectable.has(operation)) return null;
    // A write routes only for the window that sent it (CAN-8983): never a
    // bridge, an agent action or a renderer relay surface. This states the
    // rule up front for every operation; evaluateLocalRouteTarget applies
    // the same predicate (isLocalWindowCaller), so it changes no routing.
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
    async runRepository(operation, scope, caller, request, send, direct) {
      const target = evaluateWindowTarget(operation, scope, caller, request);
      if (
        !request ||
        target?.shape !== 'repository' ||
        target.worktreeId !== undefined
      )
        return direct();
      const { workspaceId, repoId } = target;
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
              ...(repoId !== undefined && { repoId }),
              authorityId,
            },
            signal,
          ),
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
      if (owner === undefined) return direct();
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
        // Nothing was sent: an unreachable daemon keeps the in-process path.
        if (daemonUnreachableReason(error) !== null) return fallBack(direct);
        throw error;
      }
      if (owner.aborted) throw quitting();
      // Only main's own proven peer holds worker.git.worktree.write; a daemon
      // that also serves the add's modes advertises their revision.
      const advertised = client.manifest.schemaRevisions?.get(operation) ?? 1;
      // CAN-10710: a daemon that doesn't serve the made branch's commit
      // (revision 5) still takes the add, at the revision its fields need.
      // Its answer says neither whether the add made the branch nor at which
      // commit, so the cancel compares with the tip at cleanup start.
      const sent = advertised < 5 ? withoutAddCommitRevision(params) : params;
      if (
        !client.manifest.has('operations', operation) ||
        (sent.revision !== undefined && advertised < sent.revision)
      )
        return fallBack(direct);
      const signal = AbortSignal.any([owner, client.signal]);
      const now = options.now ?? Date.now;
      const pending = client
        .instruction(
          'worker.git.worktree.add',
          { ...sent, scope: { ...scope, authorityId } },
          {
            signal,
            metadata: {
              deadlineAt: new Date(
                now() + DAEMON_GIT_LIFECYCLE_DEADLINE_MS,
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
      options.track?.(pending);
      return pending;
    },
    async revertCheckoutFile(caller, request, params) {
      const operation = 'worker.git.checkout.file.revert' as const;
      // CAN-9912 Ruling 14:10: a paired Remote Control controller's revert
      // goes on main's own peer session as revision 2 naming the device, for
      // the daemon to admit (git-bridge-admission.ts). It never runs in
      // process: whatever cannot be sent is refused.
      const bridge = remoteBridgeOfCaller(caller);
      // L6 revert-file (Ruling 08:20 Q1, Ruling 13:58): a window revert the
      // daemon does not take is refused too; nothing runs in process.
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
      // CAN-9912 L6 NAMED RESIDUAL (Ruling 13:58 Q1, provisional): the
      // default Bot's (App Advisor's) home has no core-daemon owner until
      // CAN-4735, so its revert is refused, never run in main.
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
      // The core Git session is shared, so it keeps the app's lifetime; the
      // bridge's own lifetime only cancels this call.
      const session = bridge === null ? undefined : options.lifecycleOwner;
      if (
        target.shape !== 'repository' ||
        target.worktreeId === undefined ||
        (bridge !== null && (session === undefined || mayCommit === undefined))
      )
        return refuse();
      const owner = options.lifetime.ownerFor(request.sender);
      // CAN-9912 Ruling 18:32: this computer's window revert refuses a daemon
      // outage (#13649); a paired one keeps its own refusal (#13645).
      if (bridge === null && options.reachable?.() === false)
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
      // A controller that lost its pairing while this waited sends nothing.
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
      options.track?.(pending);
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
      // Cancel the local desktop scope first (using desktop-side scope IDs so
      // keys match beginGitActionCancellationScope and withLocalSignal even if
      // resolveWorktreeTargetIds remaps daemon IDs) so a pending write blocked
      // on the connection resolves as cancelled before it reaches the daemon.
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
      options.track?.(pending);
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
    | WorkerGitBranchDeleteResult
    | WorkerGitFetchResult
    | WorkerGitPullResult
    | WorkerGitCommitResult
    | WorkerGitOperationHandle
    | WorkerGitMergeResult
  > {
    const { route, direct, request } = this;
    const [name, params, options] = args;
    // Built inside the request's async context, once per call.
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
    // Augment the caller signal with the local desktop scope signal so a
    // cancel accepted by requestGitActionCancellation is honoured after the
    // daemon connection resolves, before the write is ever sent.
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
      case 'worker.git.branch.delete': {
        return route.runRepository(
          name,
          params.scope,
          options.caller,
          request,
          (client, scope, signal) =>
            client.instruction(
              'worker.git.branch.delete',
              { ...params, scope },
              call(signal),
            ),
          () => direct.instruction(name, params, options),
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
