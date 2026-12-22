export { prepareSplitInputs } from './split-inputs';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_QUERY_DEFINITIONS,
  type CorePullRequestSplitInputs,
  type CorePullRequestSplitExecutionEntry,
  type CorePullRequestSplitLockEntry,
  type CorePullRequestSplitWorkflowApproveResult,
  type CorePullRequestSplitWorkflowBlockerKind,
  type CorePullRequestSplitWorkflowCancelResult,
  type CorePullRequestSplitWorkflowDiscardResult,
  type CorePullRequestSplitWorkflowExitResult,
  type CorePullRequestSplitWorkflowHostBlockers,
  type CorePullRequestSplitWorkflowMode,
  type CorePullRequestSplitWorkflowPhase,
  type CorePullRequestSplitWorkflowStartResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isValidId } from '../identifiers';
import {
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '../w5/worktree-storage-keys';
import { decodeSplitMapFile, SPLIT_MAP_FILE_MAX_BYTES } from './split-map-read';

/*
 * `core.pullRequest.splitWorkflow.*` (CAN-9912 L6): daemon-side split workflow
 * lock, execution coordination, cancellation, exit settlement and split-map
 * discard operations for the launching desktop's proven peer.
 *
 * State model:
 * - Active split locks and in-flight execution reservations live in memory for
 *   the daemon's lifetime (intentionally not persisted across restarts;
 *   persisted split maps govern resume).
 * - Every mutating acquisition or discard (`start`, `approve`, `discard`)
 *   resolves a canonical worktree key via `resolveKey` (production:
 *   `worktreeFenceKey` backed by `lookupWorktreeRoot`) and requires a complete
 *   live `SplitWorkflowHostCoordination` contract (blocker probe, host
 *   reservation, and live execution handle probe). Missing/unwired coordination
 *   or unresolved targets fail closed with
 *   `core.pullRequest.splitWorkflow.unavailable` — never falling back to raw ID
 *   pairs or synthetic data keys.
 * - `start`, `approve`, `exit`, `settleExecution`, and `discard` are serialized
 *   per canonical worktree key. `discard` establishes live host exclusion
 *   (reusing the held split lock's host reservation when locked, or acquiring a
 *   temporary host reservation when unlocked) through its `lstat` confinement
 *   checks, split-map read, `unlink`, and projection cleanup.
 * - `start` and `approve` accept a caller-owned `acquisitionId` exposed by
 *   `lockState.get` alongside `runId` and `activeExecutions`. Replaying with
 *   the same `acquisitionId` is idempotent (returning the same `runId`), and
 *   `exit({ acquisitionId, settled: true })` performs acknowledged
 *   ownership-scoped release for abandoned calls after a lost response.
 * - In-flight executions retain an independent execution reservation keyed by
 *   canonical worktree key until the matching `runId` or `acquisitionId`
 *   explicitly settles (`exit` with `settled: true` or `settleExecution`).
 * - Wire `_meta.deadlineAt` and `context.signal` are propagated as bounded
 *   `AbortSignal` + deadline into every host coordination call, key resolution,
 *   pipeline scan, and discard I/O. Late-resolving host acquisitions are
 *   automatically released, and rejected or timed-out releases are never
 *   swallowed: they report via `onCleanupError`, retain recoverable cleanup
 *   state in `pendingReservationCleanups`, and retry before re-admitting the
 *   worktree.
 */

export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PULL_REQUEST_SPLIT_WORKFLOW_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_SPLIT_WORKFLOW_INSTRUCTION_DEFINITIONS),
];

/** Maximum size of a single pipeline execution state JSON read during start admission. */
export const SPLIT_WORKFLOW_EXECUTION_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** Default bound for confirming a host reservation release before recording pending cleanup. */
export const SPLIT_WORKFLOW_DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

export interface SplitWorkflowCancelEvent {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly runId: string;
}

export type SplitWorkflowExecutionStatus = 'running' | 'cancelling';

export interface SplitWorkflowPipelineOwnerFields {
  readonly owner_pid?: number;
  readonly owner_start_identity?: string;
  readonly owner_lease_epoch?: number;
}

export interface SplitWorkflowCallBounds {
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}

/**
 * Host-side reservation acquired alongside a split lock or unlocked discard
 * (e.g. Electron main's split-lock / Git-action exclusion + daemon mutation
 * fence confirmation).
 */
export interface SplitWorkflowHostReservation {
  /** Releases the host reservation and mutation fence. Must be idempotent. */
  release(): Promise<void> | void;
}

/**
 * Explicit host coordination contract for split-workflow admission and
 * destructive discard exclusion.
 *
 * When not wired (e.g. while `ipc/github.ts` and `mutation-fence.ts` are
 * hands-off), `start`, `approve`, and `discard` fail closed with
 * `core.pullRequest.splitWorkflow.unavailable`.
 */
export interface SplitWorkflowHostCoordination {
  /**
   * Live host blocker probe (active chat, active Git action). Called before
   * acquiring the host reservation and AGAIN under the held reservation
   * (matching `ipc/github.ts:4167-4200`). Receives call cancellation/deadline
   * bounds so stalled probes can abort promptly.
   */
  probeBlockers(
    projectId: string,
    worktreeId: string,
    canonicalKey: string,
    bounds?: SplitWorkflowCallBounds,
  ):
    | Promise<CorePullRequestSplitWorkflowHostBlockers | null | undefined>
    | CorePullRequestSplitWorkflowHostBlockers
    | null
    | undefined;

  /**
   * Atomically checks synchronous host exclusions (Git actions, workflow
   * control holds, workspace deletion/retention/archive leases), takes the
   * host reservation, and confirms the mutation fence on `canonicalKey`.
   * Must leave no reservation held if it throws or rejects. Receives call
   * cancellation/deadline bounds; if it resolves after abort, the coordinator
   * automatically releases the late reservation.
   */
  acquireReservation(params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly canonicalKey: string;
    readonly purpose?: 'start' | 'discard';
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<SplitWorkflowHostReservation> | SplitWorkflowHostReservation;

  /**
   * Required live pipeline execution handle check (matching
   * `isExecutionRunningAnywhere(executionId)` in `ipc/github.ts:929`), so
   * pending replays with an active handle block split starts before disk
   * state transitions to `running`.
   */
  isExecutionRunning(
    executionId: string,
    bounds?: SplitWorkflowCallBounds,
  ): Promise<boolean> | boolean;

  /**
   * Owner-fence orphan check for pending foreign-PID executions (matching
   * `isKnownOrphanedExecution(state)` in `owner-fence.ts:328`).
   */
  isKnownOrphanedExecution?(
    state: SplitWorkflowPipelineOwnerFields,
    bounds?: SplitWorkflowCallBounds,
  ): Promise<boolean> | boolean;
}

export type SplitWorkflowCleanupPhase =
  | 'rollback'
  | 'late-acquire'
  | 'exit'
  | 'settle'
  | 'discard'
  | 'retry';

export interface SplitWorkflowCleanupErrorEvent {
  readonly canonicalKey: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly phase: SplitWorkflowCleanupPhase;
  readonly error: unknown;
}

export interface SplitWorkflowPendingReservationCleanup {
  readonly canonicalKey: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly status: 'awaiting-late-acquire' | 'release-pending';
  readonly attempts: number;
  readonly lastErrorMessage: string | null;
}

export interface SplitWorkflowFileSystem {
  readonly lstat: (filePath: string) => Promise<{
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
    readonly size: number;
  }>;
  readonly readdir: (dirPath: string) => Promise<readonly string[]>;
  readonly readFile: (filePath: string, encoding: 'utf8') => Promise<string>;
  readonly unlink: (filePath: string) => Promise<void>;
}

export interface SplitWorkflowHeldState {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly canonicalKey: string;
  readonly mode: CorePullRequestSplitWorkflowMode;
  readonly acquisitionId: string | null;
  executionAcquisitionId: string | null;
  phase: CorePullRequestSplitWorkflowPhase;
  executing: boolean;
  runId: string | null;
  cancelled: boolean;
  statusMessage: string;
  readonly hostReservation: SplitWorkflowHostReservation;
}

interface SplitWorkflowExecutionReservation {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly canonicalKey: string;
  readonly runId: string;
  readonly acquisitionId: string | null;
  status: SplitWorkflowExecutionStatus;
  readonly hostReservation: SplitWorkflowHostReservation;
}

interface PendingCleanupEntry {
  readonly id: number;
  readonly canonicalKey: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  status: 'awaiting-late-acquire' | 'release-pending';
  reservation?: SplitWorkflowHostReservation;
  attempts: number;
  lastError: unknown;
}

export interface SplitWorkflowCoordinatorOptions {
  /** Canonical data root served by this daemon. */
  readonly dataRoot: string;
  /**
   * Resolves a `(projectId, worktreeId)` pair to a canonical worktree key
   * (production: `worktreeFenceKey` over `lookupWorktreeRoot`). Missing or
   * failing resolution refuses acquisition, approval, and discard; raw ID
   * pairs and synthetic keys are never used.
   */
  readonly resolveKey?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<string> | string;
  /** Live host coordination contract (blocker probe + reservation + live handle probe). */
  readonly hostCoordination?: SplitWorkflowHostCoordination;
  /** Dynamic host coordination lookup (used by daemon wiring). */
  readonly getHostCoordination?: () =>
    | SplitWorkflowHostCoordination
    | undefined;
  /**
   * Resolves the worktree's owned-storage key for `workspace_split_maps`.
   * Defaults to the W5 worktree storage key lookup.
   */
  readonly storageKey?: (projectId: string, worktreeId: string) => string;
  /**
   * Projects a saved worktree reference (UUID or legacy storage key) to its
   * current worktree ID (matching `execution-state.ts:2267-2281`).
   * Defaults to `worktreeIdForSavedReference`.
   */
  readonly projectWorktreeId?: (
    projectId: string,
    savedWorktreeId: string,
  ) => string;
  /** Optional hook to check whether an execution owner PID is still alive. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Optional override for live execution handle checks. */
  readonly isExecutionRunning?: (
    executionId: string,
    bounds?: SplitWorkflowCallBounds,
  ) => Promise<boolean> | boolean;
  /** Optional override for owner-fence orphan checks on pending executions. */
  readonly isKnownOrphanedExecution?: (
    state: SplitWorkflowPipelineOwnerFields,
    bounds?: SplitWorkflowCallBounds,
  ) => Promise<boolean> | boolean;
  /** Optional filesystem overrides (for deterministic interleaving tests). */
  readonly fs?: Partial<SplitWorkflowFileSystem>;
  /** Optional clock override (epoch ms; defaults to `Date.now`). */
  readonly now?: () => number;
  /** Optional ID generator for execution runs (deterministic override for tests). */
  readonly nextRunId?: () => string;
  /** Optional bound (ms) for confirming host reservation release. */
  readonly cleanupTimeoutMs?: number;
  /** Optional observer invoked whenever host reservation cleanup rejects or times out. */
  readonly onCleanupError?: (event: SplitWorkflowCleanupErrorEvent) => void;
}

export interface SplitWorkflowCoordinator {
  getLockState(): CorePullRequestSplitLockEntry[];
  getActiveExecutions(): CorePullRequestSplitExecutionEntry[];
  getPendingReservationCleanups(): SplitWorkflowPendingReservationCleanup[];
  retryPendingReservationCleanups(canonicalKey?: string): Promise<{
    readonly recovered: number;
    readonly remaining: SplitWorkflowPendingReservationCleanup[];
  }>;
  getActiveExecution(
    projectId: string,
    worktreeId: string,
  ): Promise<
    | {
        readonly runId: string;
        readonly status: SplitWorkflowExecutionStatus;
        readonly acquisitionId: string | null;
      }
    | undefined
  >;
  start(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly mode?: CorePullRequestSplitWorkflowMode;
      readonly hostBlockers?: CorePullRequestSplitWorkflowHostBlockers;
      readonly acquisitionId?: string;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowStartResult>;
  approve(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly operation?: string;
      readonly acquisitionId?: string;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowApproveResult>;
  cancel(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly acquisitionId?: string;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowCancelResult>;
  exit(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly runId?: string;
      readonly acquisitionId?: string;
      readonly settled?: boolean;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowExitResult>;
  settleExecution(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly runId?: string;
      readonly acquisitionId?: string;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowExitResult>;
  discard(
    params: {
      readonly projectId: string;
      readonly worktreeId: string;
    } & SplitWorkflowCallBounds,
  ): Promise<CorePullRequestSplitWorkflowDiscardResult>;
  onCancel(listener: (event: SplitWorkflowCancelEvent) => void): () => void;
  getProjection(
    projectId: string,
    worktreeId: string,
  ):
    | {
        readonly phase: CorePullRequestSplitWorkflowPhase;
        readonly statusMessage: string;
      }
    | undefined;
}

interface CallAbortScope {
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number | undefined;
  readonly bounds: SplitWorkflowCallBounds;
  readonly retryOnDeadline: 'never' | 'same_request';
  assertActive(): void;
  race<T>(
    promise: Promise<T>,
    hooks?: {
      readonly onLateResolve?: (value: T) => void;
      readonly onLateReject?: (error: unknown) => void;
    },
  ): Promise<T>;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortOrDeadlineError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'deadline_exceeded' ||
      error.payload.kind === 'cancelled')
  );
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    isRecord(error) && typeof error.code === 'string' && error.code === code
  );
}

function errorMessageOf(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message;
  }
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function toRejectionError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (isRecord(error)) {
    const message =
      typeof error.message === 'string' ? error.message : 'Operation failed';
    const wrapped = new Error(message);
    if (typeof error.code === 'string') {
      Object.assign(wrapped, { code: error.code });
    }
    return wrapped;
  }
  return new Error(typeof error === 'string' ? error : 'Operation failed');
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, 'EPERM');
  }
}

function parseDeadlineAtMs(deadlineAt: string | undefined): number | undefined {
  if (deadlineAt === undefined) return undefined;
  const parsed = Date.parse(deadlineAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function splitWorkflowError(
  kind: 'conflict' | 'failed_precondition' | 'unavailable',
  code:
    | 'core.pullRequest.splitWorkflow.alreadyLocked'
    | 'core.pullRequest.splitWorkflow.notLocked'
    | 'core.pullRequest.splitWorkflow.executionInProgress'
    | 'core.pullRequest.splitWorkflow.blocked'
    | 'core.pullRequest.splitWorkflow.unavailable',
  message: string,
  details?: Record<string, string>,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
    ...(details ? { details } : {}),
  });
}

function blockerMessage(
  blocker: CorePullRequestSplitWorkflowBlockerKind,
): string {
  switch (blocker) {
    case 'active-chat':
      return 'Cannot start a Split PR while a chat is still working in this worktree. Wait for it to finish first.';
    case 'running-pipeline':
      return 'Cannot start a Split PR while a workflow is running or paused in this worktree. Wait for it to finish or cancel it first.';
    case 'active-git-action':
      return 'Cannot start a Split PR while a Git action is running in this worktree. Wait for it to finish first.';
  }
}

function createCallAbortScope(
  bounds: SplitWorkflowCallBounds | undefined,
  retryOnDeadline: 'never' | 'same_request',
  now: () => number,
): CallAbortScope {
  const controller = new AbortController();
  const parentSignal = bounds?.signal;
  const deadlineAtMs = bounds?.deadlineAtMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const abortWith = (reason: unknown): void => {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  const onParentAbort = (): void => {
    abortWith(parentSignal?.reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      abortWith(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (deadlineAtMs !== undefined && !controller.signal.aborted) {
    const remaining = deadlineAtMs - now();
    if (remaining <= 0) {
      abortWith('deadline');
    } else {
      timer = setTimeout(() => abortWith('deadline'), remaining);
      timer.unref?.();
    }
  }

  const toAbortError = (): CanopyOperationError => {
    if (
      (deadlineAtMs !== undefined && now() >= deadlineAtMs) ||
      controller.signal.reason === 'deadline' ||
      parentSignal?.reason === 'deadline'
    ) {
      return canopyDeadlineExceededError(
        'The split workflow request deadline expired before completion.',
        { kind: retryOnDeadline },
      );
    }
    return canopyCancelledError();
  };

  const assertActive = (): void => {
    if (deadlineAtMs !== undefined && now() >= deadlineAtMs) {
      abortWith('deadline');
    }
    if (parentSignal?.aborted) {
      abortWith(parentSignal.reason);
    }
    if (controller.signal.aborted) {
      throw toAbortError();
    }
  };

  const childBounds: SplitWorkflowCallBounds = {
    signal: controller.signal,
    ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
  };

  const race = <T>(
    promise: Promise<T>,
    hooks?: {
      readonly onLateResolve?: (value: T) => void;
      readonly onLateReject?: (error: unknown) => void;
    },
  ): Promise<T> => {
    try {
      assertActive();
    } catch (error) {
      void promise.then(
        (value) => hooks?.onLateResolve?.(value),
        (lateError: unknown) => hooks?.onLateReject?.(lateError),
      );
      return Promise.reject(toRejectionError(error));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(toAbortError());
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          controller.signal.removeEventListener('abort', onAbort);
          if (settled) {
            hooks?.onLateResolve?.(value);
            return;
          }
          try {
            assertActive();
          } catch (error) {
            settled = true;
            hooks?.onLateResolve?.(value);
            reject(toRejectionError(error));
            return;
          }
          settled = true;
          resolve(value);
        },
        (error: unknown) => {
          controller.signal.removeEventListener('abort', onAbort);
          if (settled) {
            hooks?.onLateReject?.(error);
            return;
          }
          settled = true;
          reject(toRejectionError(error));
        },
      );
    });
  };

  const dispose = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    parentSignal?.removeEventListener('abort', onParentAbort);
  };

  return {
    signal: controller.signal,
    deadlineAtMs,
    bounds: childBounds,
    retryOnDeadline,
    assertActive,
    race,
    dispose,
  };
}

function executionTargetsWorktree(
  parsed: Record<string, unknown>,
  projectId: string,
  canonicalWorktreeId: string,
  projectWorktreeId: (projectId: string, savedWorktreeId: string) => string,
): boolean {
  // Match `projectSavedWorktreeOwners` in `execution-state.ts:2267-2281`:
  // project both top-level `(project_id, worktree_id)` and worktree-scoped
  // `target` records from saved references (legacy storage keys or UUIDs).
  if (
    parsed.project_id === projectId &&
    typeof parsed.worktree_id === 'string' &&
    projectWorktreeId(parsed.project_id, parsed.worktree_id) ===
      canonicalWorktreeId
  ) {
    return true;
  }
  if (
    isRecord(parsed.target) &&
    parsed.target.scope === 'worktree' &&
    parsed.target.workspace_id === projectId &&
    typeof parsed.target.worktree_id === 'string' &&
    projectWorktreeId(parsed.target.workspace_id, parsed.target.worktree_id) ===
      canonicalWorktreeId
  ) {
    return true;
  }
  return false;
}

async function hasActivePipelineExecutionForWorktree(params: {
  readonly dataRoot: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly fs: SplitWorkflowFileSystem;
  readonly projectWorktreeId: (
    projectId: string,
    savedWorktreeId: string,
  ) => string;
  readonly isExecutionRunning: (
    executionId: string,
    bounds?: SplitWorkflowCallBounds,
  ) => Promise<boolean> | boolean;
  readonly isKnownOrphanedExecution: (
    state: SplitWorkflowPipelineOwnerFields,
    bounds?: SplitWorkflowCallBounds,
  ) => Promise<boolean> | boolean;
  readonly scope: CallAbortScope;
}): Promise<boolean> {
  const {
    dataRoot,
    projectId,
    worktreeId,
    fs,
    projectWorktreeId,
    isExecutionRunning,
    isKnownOrphanedExecution,
    scope,
  } = params;
  scope.assertActive();
  const dir = join(dataRoot, 'pipeline-executions');
  let dirInfo;
  try {
    dirInfo = await scope.race(fs.lstat(dir));
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    return false;
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return false;

  let entries: readonly string[];
  try {
    entries = await scope.race(fs.readdir(dir));
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    return false;
  }

  const canonicalWorktreeId = projectWorktreeId(projectId, worktreeId);

  for (const name of entries) {
    scope.assertActive();
    if (!name.endsWith('.json')) continue;
    const filePath = join(dir, name);
    let info;
    try {
      info = await scope.race(fs.lstat(filePath));
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      continue;
    }
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size > SPLIT_WORKFLOW_EXECUTION_FILE_MAX_BYTES
    ) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await scope.race(fs.readFile(filePath, 'utf8')));
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (
      !executionTargetsWorktree(
        parsed,
        projectId,
        canonicalWorktreeId,
        projectWorktreeId,
      )
    ) {
      continue;
    }
    const status = parsed.status;
    if (status === 'running' || status === 'paused') {
      return true;
    }
    if (status === 'pending') {
      const executionId =
        typeof parsed.id === 'string' && parsed.id.length > 0
          ? parsed.id
          : name.slice(0, -'.json'.length);
      // Match `pendingExecutionBlocksSplit` (`ipc/github.ts:925-937`):
      // a live handle blocks even before `persistStart` installs `running`
      // on disk (including when owned by the current process). Fail closed if
      // the live-handle probe errors rather than defaulting to false.
      let runningLive: boolean;
      try {
        runningLive = await scope.race(
          Promise.resolve().then(() =>
            isExecutionRunning(executionId, scope.bounds),
          ),
        );
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        throw splitWorkflowError(
          'failed_precondition',
          'core.pullRequest.splitWorkflow.unavailable',
          'Could not verify whether a pending pipeline execution is still running.',
          {
            workspaceId: projectId,
            worktreeId,
            reason: 'live-execution-probe-failed',
          },
        );
      }
      if (runningLive) {
        return true;
      }
      const ownerPid = parsed.owner_pid;
      if (
        typeof ownerPid === 'number' &&
        Number.isInteger(ownerPid) &&
        ownerPid > 0 &&
        ownerPid !== process.pid
      ) {
        const ownerFields: SplitWorkflowPipelineOwnerFields = {
          owner_pid: ownerPid,
          ...(typeof parsed.owner_start_identity === 'string'
            ? { owner_start_identity: parsed.owner_start_identity }
            : {}),
          ...(typeof parsed.owner_lease_epoch === 'number'
            ? { owner_lease_epoch: parsed.owner_lease_epoch }
            : {}),
        };
        let orphaned: boolean;
        try {
          orphaned = await scope.race(
            Promise.resolve().then(() =>
              isKnownOrphanedExecution(ownerFields, scope.bounds),
            ),
          );
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          // Fail closed when orphan classification throws.
          orphaned = false;
        }
        if (!orphaned) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractDiscardSummary(
  text: string,
): CorePullRequestSplitWorkflowDiscardResult {
  const map = decodeSplitMapFile(text);
  const branches: string[] = [];
  const prNumbers: number[] = [];
  if (map) {
    branches.push(map.integrationBranch);
    if (map.integrationPrNumber !== undefined) {
      prNumbers.push(map.integrationPrNumber);
    }
    for (const child of map.children) {
      branches.push(child.branchName);
      if (child.prNumber !== undefined) {
        prNumbers.push(child.prNumber);
      }
    }
  }
  return { branches, prNumbers };
}

export function createSplitWorkflowCoordinator(
  options: SplitWorkflowCoordinatorOptions,
): SplitWorkflowCoordinator {
  const storageKey = options.storageKey ?? worktreeStorageKey;
  const projectWorktreeId =
    options.projectWorktreeId ?? worktreeIdForSavedReference;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const nextRunId = options.nextRunId ?? ((): string => randomUUID());
  const now = options.now ?? Date.now;
  const cleanupTimeoutMs =
    options.cleanupTimeoutMs !== undefined &&
    Number.isFinite(options.cleanupTimeoutMs) &&
    options.cleanupTimeoutMs > 0
      ? options.cleanupTimeoutMs
      : SPLIT_WORKFLOW_DEFAULT_CLEANUP_TIMEOUT_MS;
  const fsOps: SplitWorkflowFileSystem = {
    lstat: options.fs?.lstat ?? lstat,
    readdir: options.fs?.readdir ?? readdir,
    readFile: options.fs?.readFile ?? readFile,
    unlink: options.fs?.unlink ?? unlink,
  };

  const locks = new Map<string, SplitWorkflowHeldState>();
  const activeExecutions = new Map<string, SplitWorkflowExecutionReservation>();
  const pendingCleanups = new Map<string, PendingCleanupEntry[]>();
  const projections = new Map<
    string,
    {
      readonly phase: CorePullRequestSplitWorkflowPhase;
      readonly statusMessage: string;
    }
  >();
  const cancelListeners = new Set<(event: SplitWorkflowCancelEvent) => void>();
  const worktreeChains = new Map<string, Promise<void>>();
  let nextCleanupEntryId = 0;

  const pairKey = (projectId: string, worktreeId: string): string =>
    `${projectId}\0${worktreeId}`;

  const getHostCoordination = (): SplitWorkflowHostCoordination | undefined =>
    options.hostCoordination ?? options.getHostCoordination?.();

  const requireHostCoordination = (
    projectId: string,
    worktreeId: string,
    action: 'start' | 'approve' | 'discard',
  ): {
    readonly coordination: SplitWorkflowHostCoordination;
    readonly isExecutionRunning: (
      executionId: string,
      bounds?: SplitWorkflowCallBounds,
    ) => Promise<boolean> | boolean;
  } => {
    const coordination = getHostCoordination();
    if (
      !coordination ||
      typeof coordination.probeBlockers !== 'function' ||
      typeof coordination.acquireReservation !== 'function'
    ) {
      throw splitWorkflowError(
        'failed_precondition',
        'core.pullRequest.splitWorkflow.unavailable',
        `Split PR host blocker coordination is not wired; refusing to ${action}.`,
        {
          workspaceId: projectId,
          worktreeId,
          reason: 'host-coordination-unwired',
        },
      );
    }
    const liveProbe =
      typeof coordination.isExecutionRunning === 'function'
        ? (
            executionId: string,
            bounds?: SplitWorkflowCallBounds,
          ): Promise<boolean> | boolean =>
            coordination.isExecutionRunning(executionId, bounds)
        : options.isExecutionRunning;
    if (typeof liveProbe !== 'function') {
      throw splitWorkflowError(
        'failed_precondition',
        'core.pullRequest.splitWorkflow.unavailable',
        `Split PR live pipeline execution probe is not wired; refusing to ${action}.`,
        {
          workspaceId: projectId,
          worktreeId,
          reason: 'live-execution-probe-unwired',
        },
      );
    }
    return { coordination, isExecutionRunning: liveProbe };
  };

  const isKnownOrphanedCheck = (
    coordination: SplitWorkflowHostCoordination | undefined,
  ): ((
    state: SplitWorkflowPipelineOwnerFields,
    bounds?: SplitWorkflowCallBounds,
  ) => Promise<boolean> | boolean) => {
    if (typeof coordination?.isKnownOrphanedExecution === 'function') {
      return (state, bounds) =>
        coordination.isKnownOrphanedExecution?.(state, bounds) ?? false;
    }
    return (
      options.isKnownOrphanedExecution ??
      ((state: SplitWorkflowPipelineOwnerFields): boolean => {
        const pid = state.owner_pid;
        if (
          pid === undefined ||
          !Number.isInteger(pid) ||
          pid <= 0 ||
          pid === process.pid
        ) {
          return false;
        }
        return !isProcessAlive(pid);
      })
    );
  };

  const addCleanupEntry = (entry: PendingCleanupEntry): void => {
    const list = pendingCleanups.get(entry.canonicalKey);
    if (list) {
      list.push(entry);
    } else {
      pendingCleanups.set(entry.canonicalKey, [entry]);
    }
  };

  const removeCleanupEntry = (entry: PendingCleanupEntry): void => {
    const list = pendingCleanups.get(entry.canonicalKey);
    if (!list) return;
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) {
      pendingCleanups.delete(entry.canonicalKey);
    }
  };

  const snapshotPendingCleanups =
    (): SplitWorkflowPendingReservationCleanup[] => {
      const result: SplitWorkflowPendingReservationCleanup[] = [];
      for (const entries of pendingCleanups.values()) {
        for (const entry of entries) {
          result.push({
            canonicalKey: entry.canonicalKey,
            workspaceId: entry.workspaceId,
            worktreeId: entry.worktreeId,
            status: entry.status,
            attempts: entry.attempts,
            lastErrorMessage: errorMessageOf(entry.lastError),
          });
        }
      }
      return result;
    };

  const reportCleanupError = (
    entry: PendingCleanupEntry,
    phase: SplitWorkflowCleanupPhase,
    error: unknown,
  ): void => {
    try {
      options.onCleanupError?.({
        canonicalKey: entry.canonicalKey,
        workspaceId: entry.workspaceId,
        worktreeId: entry.worktreeId,
        phase,
        error,
      });
    } catch {
      // Never let an observer failure mask primary or cleanup error handling.
    }
  };

  const attemptReleaseEntry = async (
    entry: PendingCleanupEntry,
    phase: SplitWorkflowCleanupPhase,
    timeoutMs: number = cleanupTimeoutMs,
  ): Promise<boolean> => {
    if (!entry.reservation) return false;
    const reservation = entry.reservation;
    entry.attempts += 1;
    let rawRelease: Promise<void> | undefined;
    try {
      rawRelease = Promise.resolve().then(() => reservation.release());
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(
            new Error(
              'Timed out waiting to confirm split workflow host reservation release.',
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        rawRelease?.then(
          () => {
            clearTimeout(timer);
            if (settled) {
              // Late release completion clears the pending cleanup entry.
              removeCleanupEntry(entry);
              return;
            }
            settled = true;
            resolve();
          },
          (error: unknown) => {
            clearTimeout(timer);
            if (settled) {
              entry.lastError = error;
              reportCleanupError(entry, phase, error);
              return;
            }
            settled = true;
            reject(toRejectionError(error));
          },
        );
      });
      removeCleanupEntry(entry);
      return true;
    } catch (error) {
      entry.lastError = error;
      reportCleanupError(entry, phase, error);
      return false;
    }
  };

  const releaseReservationWithRecovery = async (
    canonicalKey: string,
    reservation: SplitWorkflowHostReservation,
    meta: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly phase: SplitWorkflowCleanupPhase;
      readonly preservePrimaryError: boolean;
    },
  ): Promise<void> => {
    const entry: PendingCleanupEntry = {
      id: ++nextCleanupEntryId,
      canonicalKey,
      workspaceId: meta.workspaceId,
      worktreeId: meta.worktreeId,
      status: 'release-pending',
      reservation,
      attempts: 0,
      lastError: null,
    };
    addCleanupEntry(entry);
    const released = await attemptReleaseEntry(entry, meta.phase);
    if (!released && !meta.preservePrimaryError) {
      throw splitWorkflowError(
        'unavailable',
        'core.pullRequest.splitWorkflow.unavailable',
        'Could not confirm release of the split workflow host reservation; retry to complete cleanup.',
        {
          workspaceId: meta.workspaceId,
          worktreeId: meta.worktreeId,
          reason: 'reservation-release-failed',
        },
      );
    }
  };

  const drainPendingCleanupsForKey = async (
    canonicalKey: string,
    scope?: CallAbortScope,
  ): Promise<number> => {
    const list = pendingCleanups.get(canonicalKey);
    if (!list || list.length === 0) return 0;
    let recovered = 0;
    for (const entry of Array.from(list)) {
      scope?.assertActive();
      if (entry.status !== 'release-pending' || !entry.reservation) continue;
      const boundMs =
        scope?.deadlineAtMs !== undefined
          ? Math.max(1, Math.min(cleanupTimeoutMs, scope.deadlineAtMs - now()))
          : cleanupTimeoutMs;
      const ok = await attemptReleaseEntry(entry, 'retry', boundMs);
      if (ok) recovered += 1;
    }
    return recovered;
  };

  const assertNoPendingCleanupForKey = async (
    canonicalKey: string,
    projectId: string,
    worktreeId: string,
    scope: CallAbortScope,
  ): Promise<void> => {
    if (!pendingCleanups.has(canonicalKey)) return;
    await drainPendingCleanupsForKey(canonicalKey, scope);
    scope.assertActive();
    if (pendingCleanups.has(canonicalKey)) {
      throw splitWorkflowError(
        'unavailable',
        'core.pullRequest.splitWorkflow.unavailable',
        'A previous split workflow host reservation cleanup is still pending for this worktree.',
        {
          workspaceId: projectId,
          worktreeId,
          reason: 'reservation-cleanup-pending',
        },
      );
    }
  };

  const acquireHostReservationBounded = async (
    coordination: SplitWorkflowHostCoordination,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly canonicalKey: string;
      readonly purpose?: 'start' | 'discard';
    },
    scope: CallAbortScope,
  ): Promise<SplitWorkflowHostReservation> => {
    scope.assertActive();
    let rawSettled = false;
    let lateEntry: PendingCleanupEntry | undefined;

    const rawPromise = Promise.resolve()
      .then(() =>
        coordination.acquireReservation({
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          canonicalKey: params.canonicalKey,
          ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
          signal: scope.signal,
          ...(scope.deadlineAtMs !== undefined
            ? { deadlineAtMs: scope.deadlineAtMs }
            : {}),
        }),
      )
      .then(
        (reservation) => {
          rawSettled = true;
          return reservation;
        },
        (error: unknown) => {
          rawSettled = true;
          throw error;
        },
      );

    try {
      return await scope.race(rawPromise, {
        onLateResolve: (lateReservation) => {
          const entry: PendingCleanupEntry = lateEntry ?? {
            id: ++nextCleanupEntryId,
            canonicalKey: params.canonicalKey,
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
            status: 'release-pending',
            attempts: 0,
            lastError: null,
          };
          entry.status = 'release-pending';
          entry.reservation = lateReservation;
          if (!lateEntry) {
            lateEntry = entry;
            addCleanupEntry(entry);
          }
          void attemptReleaseEntry(entry, 'late-acquire');
        },
        onLateReject: () => {
          if (lateEntry) {
            removeCleanupEntry(lateEntry);
          }
        },
      });
    } catch (error) {
      if (!rawSettled && !lateEntry) {
        lateEntry = {
          id: ++nextCleanupEntryId,
          canonicalKey: params.canonicalKey,
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          status: 'awaiting-late-acquire',
          attempts: 0,
          lastError: error,
        };
        addCleanupEntry(lateEntry);
      }
      if (error instanceof CanopyOperationError) throw error;
      throw splitWorkflowError(
        'failed_precondition',
        'core.pullRequest.splitWorkflow.unavailable',
        error instanceof Error && error.message.length > 0
          ? error.message
          : "Couldn't confirm this worktree is locked, so a Split PR can't start. Try again.",
        { workspaceId: params.workspaceId, worktreeId: params.worktreeId },
      );
    }
  };

  const emitCancel = (event: SplitWorkflowCancelEvent): void => {
    for (const listener of Array.from(cancelListeners)) {
      listener(event);
    }
  };

  /**
   * Exclusive per-canonical-worktree async reservation. Every mutating
   * operation (`start`, `approve`, `exit`, `settleExecution`, `discard`) runs
   * inside this chain so `discard` cannot race `start`/`approve` across awaits.
   *
   * `tail` stays chained on `previous` even if a waiter times out early,
   * preserving mutual exclusion for subsequent callers.
   */
  const withWorktreeReservation = async <T>(
    key: string,
    scope: CallAbortScope,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    scope.assertActive();
    const previous = worktreeChains.get(key) ?? Promise.resolve();
    let releaseCurrent = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    worktreeChains.set(key, tail);
    void tail.finally(() => {
      if (worktreeChains.get(key) === tail) {
        worktreeChains.delete(key);
      }
    });
    try {
      await scope.race(previous);
      scope.assertActive();
      return await fn();
    } finally {
      releaseCurrent();
    }
  };

  /**
   * Resolves a canonical worktree key via `options.resolveKey`. If the direct
   * lookup fails and `projectWorktreeId` maps a legacy saved reference to a
   * current worktree ID, retries once with the projected ID so both UUIDs and
   * legacy references map to the same physical checkout key.
   */
  const tryResolveCanonicalKey = async (
    projectId: string,
    worktreeId: string,
    scope?: CallAbortScope,
  ): Promise<string | undefined> => {
    if (!options.resolveKey) return undefined;
    const resolveKeyFn = options.resolveKey;
    const runLookup = async (targetId: string): Promise<string | undefined> => {
      const lookup = Promise.resolve().then(() =>
        resolveKeyFn(projectId, targetId),
      );
      const result = scope ? await scope.race(lookup) : await lookup;
      return typeof result === 'string' && result.length > 0
        ? result
        : undefined;
    };
    try {
      const direct = await runLookup(worktreeId);
      if (direct !== undefined) return direct;
    } catch (error) {
      if (isAbortOrDeadlineError(error)) throw error;
      // Retry with projected current ID below if this was a legacy saved reference.
    }
    const projected = projectWorktreeId(projectId, worktreeId);
    if (projected === worktreeId) return undefined;
    try {
      return await runLookup(projected);
    } catch (error) {
      if (isAbortOrDeadlineError(error)) throw error;
      return undefined;
    }
  };

  /**
   * Resolves a canonical worktree key for mutating operations (`start`,
   * `approve`, `discard`). Refuses when no resolver is configured or when the
   * worktree cannot be resolved.
   */
  const resolveCanonicalKeyForMutation = async (
    projectId: string,
    worktreeId: string,
    action: 'start' | 'approve' | 'discard',
    scope: CallAbortScope,
  ): Promise<string> => {
    const key = await tryResolveCanonicalKey(projectId, worktreeId, scope);
    if (key === undefined) {
      const message =
        action === 'discard'
          ? "Couldn't resolve this worktree, so its split map can't be safely discarded."
          : action === 'approve'
            ? "Couldn't resolve this worktree, so the Split PR can't be approved."
            : "Couldn't find this worktree, so a Split PR can't start.";
      throw splitWorkflowError(
        'failed_precondition',
        'core.pullRequest.splitWorkflow.unavailable',
        message,
        { workspaceId: projectId, worktreeId, reason: 'unresolved-worktree' },
      );
    }
    return key;
  };

  const findTrackedKeyByIds = (
    projectId: string,
    worktreeId: string,
  ): string | undefined => {
    for (const [key, held] of locks) {
      if (held.workspaceId === projectId && held.worktreeId === worktreeId) {
        return key;
      }
    }
    for (const [key, exec] of activeExecutions) {
      if (exec.workspaceId === projectId && exec.worktreeId === worktreeId) {
        return key;
      }
    }
    const projected = projectWorktreeId(projectId, worktreeId);
    for (const [key, held] of locks) {
      if (
        held.workspaceId === projectId &&
        projectWorktreeId(held.workspaceId, held.worktreeId) === projected
      ) {
        return key;
      }
    }
    for (const [key, exec] of activeExecutions) {
      if (
        exec.workspaceId === projectId &&
        projectWorktreeId(exec.workspaceId, exec.worktreeId) === projected
      ) {
        return key;
      }
    }
    return undefined;
  };

  const findActiveKey = async (
    projectId: string,
    worktreeId: string,
    scope?: CallAbortScope,
  ): Promise<string | undefined> => {
    const direct = findTrackedKeyByIds(projectId, worktreeId);
    if (direct !== undefined) return direct;
    const resolved = await tryResolveCanonicalKey(projectId, worktreeId, scope);
    if (
      resolved !== undefined &&
      (locks.has(resolved) || activeExecutions.has(resolved))
    ) {
      return resolved;
    }
    return undefined;
  };

  const assertHostBlockersClear = (
    projectId: string,
    worktreeId: string,
    blockers: CorePullRequestSplitWorkflowHostBlockers | null | undefined,
  ): void => {
    if (blockers?.activeChat === true) {
      throw splitWorkflowError(
        'conflict',
        'core.pullRequest.splitWorkflow.blocked',
        blockerMessage('active-chat'),
        {
          workspaceId: projectId,
          worktreeId,
          blocker: 'active-chat',
        },
      );
    }
    if (blockers?.activeGitAction === true) {
      throw splitWorkflowError(
        'conflict',
        'core.pullRequest.splitWorkflow.blocked',
        blockerMessage('active-git-action'),
        {
          workspaceId: projectId,
          worktreeId,
          blocker: 'active-git-action',
        },
      );
    }
  };

  const clearProjectionsFor = (
    projectId: string,
    worktreeId: string,
    held?: { readonly workspaceId: string; readonly worktreeId: string },
  ): void => {
    projections.delete(pairKey(projectId, worktreeId));
    const projected = projectWorktreeId(projectId, worktreeId);
    if (projected !== worktreeId) {
      projections.delete(pairKey(projectId, projected));
    }
    if (held) {
      projections.delete(pairKey(held.workspaceId, held.worktreeId));
    }
  };

  const runExit = async (params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly runId?: string;
    readonly acquisitionId?: string;
    readonly settled?: boolean;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<CorePullRequestSplitWorkflowExitResult> => {
    const {
      projectId,
      worktreeId,
      runId,
      acquisitionId,
      settled = false,
    } = params;
    const scope = createCallAbortScope(
      {
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
        ...(params.deadlineAtMs !== undefined
          ? { deadlineAtMs: params.deadlineAtMs }
          : {}),
      },
      'same_request',
      now,
    );

    try {
      scope.assertActive();

      if (settled && runId === undefined && acquisitionId === undefined) {
        throw canopyInvalidArgumentError(
          'Settling a split PR execution requires its matching runId or acquisitionId.',
        );
      }

      const key = await findActiveKey(projectId, worktreeId, scope);
      scope.assertActive();
      if (key === undefined) {
        // Retry any pending host reservation cleanup for this target on exit retry.
        const resolvedForCleanup = await tryResolveCanonicalKey(
          projectId,
          worktreeId,
          scope,
        );
        scope.assertActive();
        if (
          resolvedForCleanup !== undefined &&
          pendingCleanups.has(resolvedForCleanup)
        ) {
          await drainPendingCleanupsForKey(resolvedForCleanup, scope);
          scope.assertActive();
          if (pendingCleanups.has(resolvedForCleanup)) {
            throw splitWorkflowError(
              'unavailable',
              'core.pullRequest.splitWorkflow.unavailable',
              'Could not confirm release of the split workflow host reservation; retry to complete cleanup.',
              {
                workspaceId: projectId,
                worktreeId,
                reason: 'reservation-release-failed',
              },
            );
          }
        }
        if (!settled && acquisitionId === undefined && runId === undefined) {
          clearProjectionsFor(projectId, worktreeId);
        }
        return {
          exited: true,
          releasedLock: false,
          cancelledExecution: false,
          settledExecution: false,
        };
      }

      return await withWorktreeReservation(key, scope, async () => {
        const held = locks.get(key);
        const exec = activeExecutions.get(key);

        if (settled) {
          const execMatches =
            exec !== undefined &&
            (runId === undefined || exec.runId === runId) &&
            (acquisitionId === undefined ||
              exec.acquisitionId === acquisitionId);
          const nonExecutingHeldMatches =
            exec === undefined &&
            runId === undefined &&
            acquisitionId !== undefined &&
            held !== undefined &&
            held.acquisitionId === acquisitionId;

          if (execMatches) {
            activeExecutions.delete(key);
            let releasedLock = false;
            if (held && held.runId === exec.runId) {
              locks.delete(key);
              releasedLock = true;
            }
            clearProjectionsFor(projectId, worktreeId, exec);
            await releaseReservationWithRecovery(key, exec.hostReservation, {
              workspaceId: exec.workspaceId,
              worktreeId: exec.worktreeId,
              phase: 'settle',
              preservePrimaryError: false,
            });
            return {
              exited: true,
              releasedLock,
              cancelledExecution: false,
              settledExecution: true,
            };
          }

          if (nonExecutingHeldMatches) {
            locks.delete(key);
            clearProjectionsFor(projectId, worktreeId, held);
            await releaseReservationWithRecovery(key, held.hostReservation, {
              workspaceId: held.workspaceId,
              worktreeId: held.worktreeId,
              phase: 'exit',
              preservePrimaryError: false,
            });
            return {
              exited: true,
              releasedLock: true,
              cancelledExecution: false,
              settledExecution: false,
            };
          }

          return {
            exited: true,
            releasedLock: false,
            cancelledExecution: false,
            settledExecution: false,
          };
        }

        if (runId !== undefined || acquisitionId !== undefined) {
          const matchesHeld =
            held !== undefined &&
            (runId === undefined || held.runId === runId) &&
            (acquisitionId === undefined ||
              held.acquisitionId === acquisitionId ||
              held.executionAcquisitionId === acquisitionId);
          const matchesExec =
            exec !== undefined &&
            (runId === undefined || exec.runId === runId) &&
            (acquisitionId === undefined ||
              exec.acquisitionId === acquisitionId);
          if (!matchesHeld && !matchesExec) {
            return {
              exited: true,
              releasedLock: false,
              cancelledExecution: false,
              settledExecution: false,
            };
          }
        }

        let cancelledExecution = false;
        if (exec) {
          cancelledExecution = true;
          const wasCancelling = exec.status === 'cancelling';
          exec.status = 'cancelling';
          if (held && held.runId === exec.runId) {
            held.cancelled = true;
          }
          if (!wasCancelling) {
            emitCancel({
              workspaceId: exec.workspaceId,
              worktreeId: exec.worktreeId,
              runId: exec.runId,
            });
          }
        }

        let releasedLock = false;
        let reservationToRelease:
          | {
              readonly reservation: SplitWorkflowHostReservation;
              readonly workspaceId: string;
              readonly worktreeId: string;
            }
          | undefined;
        if (held) {
          locks.delete(key);
          releasedLock = true;
          clearProjectionsFor(projectId, worktreeId, held);
          // If an execution is still unwinding, it retains `hostReservation`
          // until its matching `runId` or `acquisitionId` settles (`settled: true`).
          if (!exec) {
            reservationToRelease = {
              reservation: held.hostReservation,
              workspaceId: held.workspaceId,
              worktreeId: held.worktreeId,
            };
          }
        } else {
          clearProjectionsFor(projectId, worktreeId);
        }

        if (reservationToRelease) {
          await releaseReservationWithRecovery(
            key,
            reservationToRelease.reservation,
            {
              workspaceId: reservationToRelease.workspaceId,
              worktreeId: reservationToRelease.worktreeId,
              phase: 'exit',
              preservePrimaryError: false,
            },
          );
        }

        return {
          exited: true,
          releasedLock,
          cancelledExecution,
          settledExecution: false,
        };
      });
    } finally {
      scope.dispose();
    }
  };

  return {
    getLockState(): CorePullRequestSplitLockEntry[] {
      return Array.from(locks.values(), (held) => ({
        workspaceId: held.workspaceId,
        worktreeId: held.worktreeId,
        executing: held.executing,
        runId: held.runId,
        acquisitionId: held.acquisitionId,
        executionAcquisitionId: held.executionAcquisitionId,
      }));
    },

    getActiveExecutions(): CorePullRequestSplitExecutionEntry[] {
      return Array.from(activeExecutions.values(), (exec) => ({
        workspaceId: exec.workspaceId,
        worktreeId: exec.worktreeId,
        runId: exec.runId,
        status: exec.status,
        acquisitionId: exec.acquisitionId,
      }));
    },

    getPendingReservationCleanups(): SplitWorkflowPendingReservationCleanup[] {
      return snapshotPendingCleanups();
    },

    async retryPendingReservationCleanups(canonicalKey?: string) {
      let recovered = 0;
      const keys =
        canonicalKey !== undefined
          ? pendingCleanups.has(canonicalKey)
            ? [canonicalKey]
            : []
          : Array.from(pendingCleanups.keys());
      for (const key of keys) {
        recovered += await drainPendingCleanupsForKey(key);
      }
      return {
        recovered,
        remaining: snapshotPendingCleanups(),
      };
    },

    async getActiveExecution(projectId: string, worktreeId: string) {
      const key = await findActiveKey(projectId, worktreeId);
      if (key === undefined) return undefined;
      const exec = activeExecutions.get(key);
      return exec
        ? {
            runId: exec.runId,
            status: exec.status,
            acquisitionId: exec.acquisitionId,
          }
        : undefined;
    },

    async start({
      projectId,
      worktreeId,
      mode = 'plan',
      hostBlockers,
      acquisitionId,
      signal,
      deadlineAtMs,
    }): Promise<CorePullRequestSplitWorkflowStartResult> {
      const scope = createCallAbortScope(
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
        },
        'never',
        now,
      );

      try {
        // Fail closed before any I/O when no complete live host coordination is wired.
        const { coordination: hostCoordination, isExecutionRunning } =
          requireHostCoordination(projectId, worktreeId, 'start');
        scope.assertActive();

        const key = await resolveCanonicalKeyForMutation(
          projectId,
          worktreeId,
          'start',
          scope,
        );
        scope.assertActive();

        return await withWorktreeReservation(key, scope, async () => {
          scope.assertActive();

          // Idempotent replay for the same caller-owned `acquisitionId` before
          // rejecting as alreadyLocked / executionInProgress.
          if (acquisitionId !== undefined) {
            const existingHeld = locks.get(key);
            const existingExec = activeExecutions.get(key);
            if (
              existingHeld &&
              existingHeld.workspaceId === projectId &&
              existingHeld.worktreeId === worktreeId &&
              existingHeld.acquisitionId === acquisitionId &&
              existingHeld.mode === mode &&
              !existingHeld.cancelled &&
              (mode === 'resume'
                ? existingHeld.executing &&
                  existingHeld.runId !== null &&
                  existingExec?.runId === existingHeld.runId &&
                  existingExec.acquisitionId === acquisitionId &&
                  existingExec.status === 'running'
                : !existingHeld.executing &&
                  existingHeld.executionAcquisitionId === null &&
                  existingExec === undefined)
            ) {
              return {
                mode: existingHeld.mode,
                locked: true,
                phase: existingHeld.phase,
                executing: existingHeld.executing,
                runId: existingHeld.runId,
                statusMessage: existingHeld.statusMessage,
              };
            }
          }

          await assertNoPendingCleanupForKey(key, projectId, worktreeId, scope);

          if (activeExecutions.has(key)) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.executionInProgress',
              'A split PR run is still settling for this worktree; wait for it to finish before starting another.',
              { workspaceId: projectId, worktreeId },
            );
          }
          if (
            locks.has(key) ||
            findTrackedKeyByIds(projectId, worktreeId) !== undefined
          ) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.alreadyLocked',
              'A Split PR workflow is already in progress for this worktree.',
              { workspaceId: projectId, worktreeId },
            );
          }

          // Pre-reservation admission check: caller snapshot + live host probe +
          // active pipeline executions (with identity projection & live handles).
          assertHostBlockersClear(projectId, worktreeId, hostBlockers);
          const firstProbe = await scope.race(
            Promise.resolve().then(() =>
              hostCoordination.probeBlockers(
                projectId,
                worktreeId,
                key,
                scope.bounds,
              ),
            ),
          );
          assertHostBlockersClear(projectId, worktreeId, firstProbe);
          scope.assertActive();

          const isKnownOrphaned = isKnownOrphanedCheck(hostCoordination);
          if (
            await hasActivePipelineExecutionForWorktree({
              dataRoot: options.dataRoot,
              projectId,
              worktreeId,
              fs: fsOps,
              projectWorktreeId,
              isExecutionRunning,
              isKnownOrphanedExecution: isKnownOrphaned,
              scope,
            })
          ) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.blocked',
              blockerMessage('running-pipeline'),
              {
                workspaceId: projectId,
                worktreeId,
                blocker: 'running-pipeline',
              },
            );
          }

          scope.assertActive();

          // Acquire the host reservation & confirm the mutation fence (bounded,
          // with automatic cleanup if the acquisition resolves after abort).
          const hostReservation = await acquireHostReservationBounded(
            hostCoordination,
            {
              workspaceId: projectId,
              worktreeId,
              canonicalKey: key,
              purpose: 'start',
            },
            scope,
          );

          // Recheck ALL blockers under the held reservation (matching
          // `ipc/github.ts:4189-4199`) and release the reservation (with
          // recoverable cleanup tracking) on any refusal, error, or expiry.
          try {
            scope.assertActive();
            const secondProbe = await scope.race(
              Promise.resolve().then(() =>
                hostCoordination.probeBlockers(
                  projectId,
                  worktreeId,
                  key,
                  scope.bounds,
                ),
              ),
            );
            assertHostBlockersClear(projectId, worktreeId, secondProbe);
            scope.assertActive();

            if (
              await hasActivePipelineExecutionForWorktree({
                dataRoot: options.dataRoot,
                projectId,
                worktreeId,
                fs: fsOps,
                projectWorktreeId,
                isExecutionRunning,
                isKnownOrphanedExecution: isKnownOrphaned,
                scope,
              })
            ) {
              throw splitWorkflowError(
                'conflict',
                'core.pullRequest.splitWorkflow.blocked',
                blockerMessage('running-pipeline'),
                {
                  workspaceId: projectId,
                  worktreeId,
                  blocker: 'running-pipeline',
                },
              );
            }

            // Final synchronous check right before committing in-memory state.
            scope.assertActive();
            if (activeExecutions.has(key)) {
              throw splitWorkflowError(
                'conflict',
                'core.pullRequest.splitWorkflow.executionInProgress',
                'A split PR run is still settling for this worktree; wait for it to finish before starting another.',
                { workspaceId: projectId, worktreeId },
              );
            }
            if (
              locks.has(key) ||
              findTrackedKeyByIds(projectId, worktreeId) !== undefined
            ) {
              throw splitWorkflowError(
                'conflict',
                'core.pullRequest.splitWorkflow.alreadyLocked',
                'A Split PR workflow is already in progress for this worktree.',
                { workspaceId: projectId, worktreeId },
              );
            }

            const phase: CorePullRequestSplitWorkflowPhase =
              mode === 'review'
                ? 'ready'
                : mode === 'resume'
                  ? 'running'
                  : 'preparing';
            const statusMessage =
              mode === 'review'
                ? 'Waiting for your plan approval'
                : mode === 'resume'
                  ? 'Preparing the split'
                  : 'Analyzing the PR diff';
            const executing = mode === 'resume';
            const runId = executing ? nextRunId() : null;
            const recordedAcquisitionId = acquisitionId ?? null;

            locks.set(key, {
              workspaceId: projectId,
              worktreeId,
              canonicalKey: key,
              mode,
              acquisitionId: recordedAcquisitionId,
              executionAcquisitionId: executing ? recordedAcquisitionId : null,
              phase,
              executing,
              runId,
              cancelled: false,
              statusMessage,
              hostReservation,
            });
            if (executing && runId !== null) {
              activeExecutions.set(key, {
                workspaceId: projectId,
                worktreeId,
                canonicalKey: key,
                runId,
                acquisitionId: recordedAcquisitionId,
                status: 'running',
                hostReservation,
              });
            }
            projections.set(pairKey(projectId, worktreeId), {
              phase,
              statusMessage,
            });

            return {
              mode,
              locked: true,
              phase,
              executing,
              runId,
              statusMessage,
            };
          } catch (error) {
            await releaseReservationWithRecovery(key, hostReservation, {
              workspaceId: projectId,
              worktreeId,
              phase: 'rollback',
              preservePrimaryError: true,
            });
            throw error;
          }
        });
      } finally {
        scope.dispose();
      }
    },

    async approve({
      projectId,
      worktreeId,
      operation = 'approving a split',
      acquisitionId,
      signal,
      deadlineAtMs,
    }): Promise<CorePullRequestSplitWorkflowApproveResult> {
      const scope = createCallAbortScope(
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
        },
        'never',
        now,
      );

      try {
        // Fail closed when no complete live host coordination is wired.
        requireHostCoordination(projectId, worktreeId, 'approve');
        scope.assertActive();

        const key = await resolveCanonicalKeyForMutation(
          projectId,
          worktreeId,
          'approve',
          scope,
        );
        scope.assertActive();

        return await withWorktreeReservation(key, scope, () => {
          scope.assertActive();
          const held = locks.get(key);
          const existingExec = activeExecutions.get(key);

          // Idempotent replay for the same caller-owned `acquisitionId`.
          if (
            acquisitionId !== undefined &&
            held &&
            held.executing &&
            held.runId !== null &&
            held.executionAcquisitionId === acquisitionId &&
            !held.cancelled &&
            existingExec?.runId === held.runId &&
            existingExec.acquisitionId === acquisitionId &&
            existingExec.status === 'running'
          ) {
            return {
              runId: held.runId,
              phase: 'running',
              executing: true,
              statusMessage: held.statusMessage,
            };
          }

          if (existingExec !== undefined) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.executionInProgress',
              'A split PR run is already in progress for this worktree.',
              { workspaceId: projectId, worktreeId },
            );
          }
          if (!held) {
            throw splitWorkflowError(
              'failed_precondition',
              'core.pullRequest.splitWorkflow.notLocked',
              'Cannot execute a Split PR that is not locked; start the workflow first.',
              { workspaceId: projectId, worktreeId, operation },
            );
          }
          if (held.executing) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.executionInProgress',
              'A split PR run is already in progress for this worktree.',
              { workspaceId: projectId, worktreeId },
            );
          }

          const runId = nextRunId();
          const statusMessage = 'Preparing the split';
          const recordedAcquisitionId = acquisitionId ?? null;
          held.executing = true;
          held.phase = 'running';
          held.cancelled = false;
          held.runId = runId;
          held.executionAcquisitionId = recordedAcquisitionId;
          held.statusMessage = statusMessage;
          activeExecutions.set(key, {
            workspaceId: held.workspaceId,
            worktreeId: held.worktreeId,
            canonicalKey: key,
            runId,
            acquisitionId: recordedAcquisitionId,
            status: 'running',
            hostReservation: held.hostReservation,
          });
          projections.set(pairKey(held.workspaceId, held.worktreeId), {
            phase: 'running',
            statusMessage,
          });

          return {
            runId,
            phase: 'running',
            executing: true,
            statusMessage,
          };
        });
      } finally {
        scope.dispose();
      }
    },

    async cancel({
      projectId,
      worktreeId,
      acquisitionId,
      signal,
      deadlineAtMs,
    }): Promise<CorePullRequestSplitWorkflowCancelResult> {
      const scope = createCallAbortScope(
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
        },
        'same_request',
        now,
      );
      try {
        scope.assertActive();
        const key = await findActiveKey(projectId, worktreeId, scope);
        // Recheck deadline/abort after async alias resolution before mutating
        // state or emitting cancellation.
        scope.assertActive();
        const exec = key === undefined ? undefined : activeExecutions.get(key);
        if (
          !exec ||
          (acquisitionId !== undefined && exec.acquisitionId !== acquisitionId)
        ) {
          return { cancelled: false, runId: null };
        }

        const alreadyCancelling = exec.status === 'cancelling';
        exec.status = 'cancelling';
        const held = key === undefined ? undefined : locks.get(key);
        if (held && held.runId === exec.runId) {
          held.cancelled = true;
        }
        if (!alreadyCancelling) {
          emitCancel({
            workspaceId: exec.workspaceId,
            worktreeId: exec.worktreeId,
            runId: exec.runId,
          });
        }
        return { cancelled: true, runId: exec.runId };
      } finally {
        scope.dispose();
      }
    },

    exit: runExit,

    settleExecution({
      projectId,
      worktreeId,
      runId,
      acquisitionId,
      signal,
      deadlineAtMs,
    }) {
      return runExit({
        projectId,
        worktreeId,
        ...(runId !== undefined ? { runId } : {}),
        ...(acquisitionId !== undefined ? { acquisitionId } : {}),
        settled: true,
        ...(signal !== undefined ? { signal } : {}),
        ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
      });
    },

    async discard({
      projectId,
      worktreeId,
      signal,
      deadlineAtMs,
    }): Promise<CorePullRequestSplitWorkflowDiscardResult> {
      const scope = createCallAbortScope(
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
        },
        'never',
        now,
      );

      try {
        // Fail closed before any I/O: discard requires live host exclusion AND
        // successful canonical resolution (no synthetic data key fallback).
        const { coordination: hostCoordination } = requireHostCoordination(
          projectId,
          worktreeId,
          'discard',
        );
        scope.assertActive();

        const key = await resolveCanonicalKeyForMutation(
          projectId,
          worktreeId,
          'discard',
          scope,
        );
        scope.assertActive();

        return await withWorktreeReservation(key, scope, async () => {
          scope.assertActive();
          await assertNoPendingCleanupForKey(key, projectId, worktreeId, scope);

          const held = locks.get(key);
          const exec = activeExecutions.get(key);
          if (held?.executing || exec !== undefined) {
            throw splitWorkflowError(
              'conflict',
              'core.pullRequest.splitWorkflow.executionInProgress',
              'A split PR run is in progress for this worktree; cancel it before discarding.',
              { workspaceId: projectId, worktreeId },
            );
          }

          // When no daemon split lock already holds the host reservation for
          // `key`, acquire a temporary host reservation so live host exclusion
          // (legacy split lock, Git action exclusion, mutation fence) is held
          // across the filesystem check, read, and unlink.
          const temporaryHostReservation =
            held === undefined
              ? await acquireHostReservationBounded(
                  hostCoordination,
                  {
                    workspaceId: projectId,
                    worktreeId,
                    canonicalKey: key,
                    purpose: 'discard',
                  },
                  scope,
                )
              : undefined;

          let discardResult: CorePullRequestSplitWorkflowDiscardResult;
          let releasedTemporary = false;
          const finishDiscard =
            async (): Promise<CorePullRequestSplitWorkflowDiscardResult> => {
              if (temporaryHostReservation && !releasedTemporary) {
                releasedTemporary = true;
                await releaseReservationWithRecovery(
                  key,
                  temporaryHostReservation,
                  {
                    workspaceId: projectId,
                    worktreeId,
                    phase: 'discard',
                    preservePrimaryError: false,
                  },
                );
              }
              return discardResult;
            };
          try {
            scope.assertActive();

            let mapKey: string;
            try {
              mapKey = storageKey(projectId, worktreeId);
            } catch {
              clearProjectionsFor(projectId, worktreeId, held);
              discardResult = { branches: [], prNumbers: [] };
              return await finishDiscard();
            }
            if (!isValidId(mapKey)) {
              clearProjectionsFor(projectId, worktreeId, held);
              discardResult = { branches: [], prNumbers: [] };
              return await finishDiscard();
            }

            const workspacesDir = join(options.dataRoot, 'workspaces');
            const workspaceDir = join(workspacesDir, projectId);
            const splitMapsDir = join(workspaceDir, 'split-maps');
            const filePath = join(splitMapsDir, `${mapKey}.json`);

            for (const dirPath of [workspacesDir, workspaceDir, splitMapsDir]) {
              scope.assertActive();
              try {
                const dirInfo = await scope.race(fsOps.lstat(dirPath));
                if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
                  throw splitWorkflowError(
                    'failed_precondition',
                    'core.pullRequest.splitWorkflow.unavailable',
                    'Split map directory is not a confined directory.',
                    { workspaceId: projectId, worktreeId },
                  );
                }
              } catch (error) {
                if (error instanceof CanopyOperationError) throw error;
                if (isErrnoCode(error, 'ENOENT')) {
                  clearProjectionsFor(projectId, worktreeId, held);
                  discardResult = { branches: [], prNumbers: [] };
                  return await finishDiscard();
                }
                throw splitWorkflowError(
                  'unavailable',
                  'core.pullRequest.splitWorkflow.unavailable',
                  'Could not inspect the split map directory.',
                  { workspaceId: projectId, worktreeId },
                );
              }
            }

            scope.assertActive();
            let fileInfo;
            try {
              fileInfo = await scope.race(fsOps.lstat(filePath));
            } catch (error) {
              if (error instanceof CanopyOperationError) throw error;
              if (isErrnoCode(error, 'ENOENT')) {
                clearProjectionsFor(projectId, worktreeId, held);
                discardResult = { branches: [], prNumbers: [] };
                return await finishDiscard();
              }
              throw splitWorkflowError(
                'unavailable',
                'core.pullRequest.splitWorkflow.unavailable',
                'Could not inspect the split map file.',
                { workspaceId: projectId, worktreeId },
              );
            }

            if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
              throw splitWorkflowError(
                'failed_precondition',
                'core.pullRequest.splitWorkflow.unavailable',
                'Split map path is not a confined regular file.',
                { workspaceId: projectId, worktreeId },
              );
            }

            let summary: CorePullRequestSplitWorkflowDiscardResult = {
              branches: [],
              prNumbers: [],
            };
            if (fileInfo.size <= SPLIT_MAP_FILE_MAX_BYTES) {
              try {
                summary = extractDiscardSummary(
                  await scope.race(fsOps.readFile(filePath, 'utf8')),
                );
              } catch (error) {
                if (error instanceof CanopyOperationError) throw error;
                // Malformed or unreadable map still discards cleanly with empty summary.
              }
            }

            scope.assertActive();
            try {
              await scope.race(fsOps.unlink(filePath));
            } catch (error) {
              if (error instanceof CanopyOperationError) throw error;
              if (!isErrnoCode(error, 'ENOENT')) {
                throw splitWorkflowError(
                  'unavailable',
                  'core.pullRequest.splitWorkflow.unavailable',
                  'Could not delete the split map file.',
                  { workspaceId: projectId, worktreeId },
                );
              }
            }

            clearProjectionsFor(projectId, worktreeId, held);
            discardResult = summary;
            return await finishDiscard();
          } catch (error) {
            if (temporaryHostReservation && !releasedTemporary) {
              releasedTemporary = true;
              await releaseReservationWithRecovery(
                key,
                temporaryHostReservation,
                {
                  workspaceId: projectId,
                  worktreeId,
                  phase: 'rollback',
                  preservePrimaryError: true,
                },
              );
            }
            throw error;
          }
        });
      } finally {
        scope.dispose();
      }
    },

    onCancel(listener: (event: SplitWorkflowCancelEvent) => void): () => void {
      cancelListeners.add(listener);
      return (): void => {
        cancelListeners.delete(listener);
      };
    },

    getProjection(projectId: string, worktreeId: string) {
      return projections.get(pairKey(projectId, worktreeId));
    },
  };
}

function assertTargetIds(projectId: string, worktreeId: string): void {
  if (!isValidId(projectId)) {
    throw canopyInvalidArgumentError(
      'Invalid projectId: must be lowercase alphanumeric with hyphens',
    );
  }
  if (!isValidId(worktreeId)) {
    throw canopyInvalidArgumentError(
      'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
    );
  }
}

/** `core.pullRequest.splitWorkflow.*` for the launching desktop's proven peer. */
export function createCorePullRequestSplitWorkflowModule(
  coordinator: SplitWorkflowCoordinator,
  planInputs?: (
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ) => Promise<CorePullRequestSplitInputs>,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.splitWorkflow',
    plane: 'core',
    definitions: {
      queries: CORE_PULL_REQUEST_SPLIT_WORKFLOW_QUERY_DEFINITIONS,
      instructions: CORE_PULL_REQUEST_SPLIT_WORKFLOW_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pullRequest.splitWorkflow.lockState.get': (_params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop reads its pull request split lock state.',
            );
          }
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, {
              kind: 'same_request',
            });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return Promise.resolve({
            locked: coordinator.getLockState(),
            activeExecutions: coordinator.getActiveExecutions(),
          });
        },
      },
      instructions: {
        'core.pullRequest.splitWorkflow.planInputs': async (
          params,
          context,
        ) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop prepares a pull request split.',
            );
          assertTargetIds(params.projectId, params.worktreeId);
          const deadline = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadline !== undefined && deadline <= Date.now())
            throw canopyDeadlineExceededError(undefined, { kind: 'never' });
          const signal = AbortSignal.any([
            context.signal,
            AbortSignal.timeout(
              Math.min(
                120000,
                Math.max(1, (deadline ?? Infinity) - Date.now()),
              ),
            ),
          ]);
          if (signal.aborted) throw canopyCancelledError();
          if (!planInputs)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              code: 'core.pullRequest.splitWorkflow.unavailable',
              message: 'Split PR planning is unavailable.',
              retry: { kind: 'never' },
            });
          return planInputs(params.projectId, params.worktreeId, signal);
        },
        'core.pullRequest.splitWorkflow.start': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop coordinates pull request split workflows.',
            );
          }
          assertTargetIds(params.projectId, params.worktreeId);
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, { kind: 'never' });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return coordinator.start({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
            ...(params.hostBlockers !== undefined
              ? { hostBlockers: params.hostBlockers }
              : {}),
            ...(params.acquisitionId !== undefined
              ? { acquisitionId: params.acquisitionId }
              : {}),
            signal: context.signal,
            ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
          });
        },
        'core.pullRequest.splitWorkflow.approve': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop approves pull request split workflows.',
            );
          }
          assertTargetIds(params.projectId, params.worktreeId);
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, { kind: 'never' });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return coordinator.approve({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.operation !== undefined
              ? { operation: params.operation }
              : {}),
            ...(params.acquisitionId !== undefined
              ? { acquisitionId: params.acquisitionId }
              : {}),
            signal: context.signal,
            ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
          });
        },
        'core.pullRequest.splitWorkflow.cancel': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop cancels pull request split runs.',
            );
          }
          assertTargetIds(params.projectId, params.worktreeId);
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, {
              kind: 'same_request',
            });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return coordinator.cancel({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.acquisitionId !== undefined
              ? { acquisitionId: params.acquisitionId }
              : {}),
            signal: context.signal,
            ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
          });
        },
        'core.pullRequest.splitWorkflow.exit': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop exits pull request split workflows.',
            );
          }
          assertTargetIds(params.projectId, params.worktreeId);
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, {
              kind: 'same_request',
            });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return coordinator.exit({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.runId !== undefined ? { runId: params.runId } : {}),
            ...(params.acquisitionId !== undefined
              ? { acquisitionId: params.acquisitionId }
              : {}),
            ...(params.settled !== undefined
              ? { settled: params.settled }
              : {}),
            signal: context.signal,
            ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
          });
        },
        'core.pullRequest.splitWorkflow.discard': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Only the launching desktop discards pull request split maps.',
            );
          }
          assertTargetIds(params.projectId, params.worktreeId);
          const deadlineAtMs = parseDeadlineAtMs(context.metadata.deadlineAt);
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
            throw canopyDeadlineExceededError(undefined, { kind: 'never' });
          }
          if (context.signal.aborted) throw canopyCancelledError();
          return coordinator.discard({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            signal: context.signal,
            ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
          });
        },
      },
      streams: {},
    },
  });
}
