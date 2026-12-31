import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  SplitLockStateResponse,
  SplitPrDiscardResponse,
} from '@canopy/desktop-shared/types/github';
import {
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS,
  type CanopyCallerDescriptor,
  type CorePullRequestSplitInputs,
  type CorePullRequestSplitExecutionEntry,
  type CorePullRequestSplitLockEntry,
  type CorePullRequestSplitLockStateGetResult,
  type CorePullRequestSplitWorkflowApproveResult,
  type CorePullRequestSplitWorkflowCancelResult,
  type CorePullRequestSplitWorkflowExitResult,
  type CorePullRequestSplitWorkflowHostBlockers,
  type CorePullRequestSplitWorkflowMode,
  type CorePullRequestSplitWorkflowStartResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * Pull request split workflow coordination and lockdown client for core-daemon
 * (CAN-9912 L6): routes `lockState.get`, `start`, `approve`, `cancel`, `exit`
 * and `discard` as the launching desktop's proven peer on macOS, Linux and
 * Windows (`win32: true`).
 *
 * Unavailable daemon: the six direct daemon RPC helpers reject with no
 * in-process fallback. `readSplitLockStateSnapshot` unions
 * `readSplitLockStateFromDaemon` with Electron main's host-local lock mirror
 * (which also tracks temporary-workspace splits and boot reconciliation taken
 * without `splitWorkflow.start`) and returns that host-local mirror when the
 * daemon read fails (in-memory host state, not a backend fallback; zero disk
 * writes).
 * Every call propagates a wire `_meta.deadlineAt` matching the local timeout
 * bound. `start` and `approve` attach a caller-owned `acquisitionId` (minted
 * when omitted) so:
 * - replaying with the same `acquisitionId` returns the same committed result
 *   and `runId` idempotently;
 * - `reconcileSplitWorkflowAcquisitionInDaemon` reads `lockState.get` to match
 *   `acquisitionId` / `executionAcquisitionId` / `activeExecutions` and recover
 *   any committed `runId`;
 * - `releaseAbandonedSplitWorkflowAcquisitionInDaemon` sends an acknowledged
 *   `exit({ acquisitionId, settled: true })` to release an abandoned
 *   acquisition without disturbing another caller's lock or execution (invoked
 *   automatically when a route-minted acquisition times out after dispatch).
 *
 * Wired from `apps/desktop-app/src/main/ipc/github.ts` for all six
 * `github:split-*` IPC handlers (`github:split-lock-state`,
 * `github:split-pr-cancel`, `github:split-pr-discard`,
 * `github:split-workflow-exit`, `github:split-workflow-start`, and
 * `github:split-workflow-approve`).
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_SPLIT_WORKFLOW_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** A stalled daemon fails the call after this rather than hanging the UI. */
export const DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS = 15_000;

/** Bound for acknowledged abandonment release after a timed-out mutation. */
export const DAEMON_SPLIT_WORKFLOW_CLEANUP_TIMEOUT_MS = 5_000;

export interface DaemonSplitWorkflowCallOptions {
  readonly timeoutMs?: number;
}

export interface DaemonSplitWorkflowAcquireOptions extends DaemonSplitWorkflowCallOptions {
  /**
   * Whether to automatically send an acknowledged `exit({ acquisitionId,
   * settled: true })` when a dispatched `start` or `approve` fails with an
   * ambiguous/timeout error. Defaults to `true` when the route minted
   * `acquisitionId` internally, and `false` when the caller supplied its own
   * `acquisitionId` for manual reconciliation or replay.
   */
  readonly releaseOnTimeout?: boolean;
  /** Optional timeout bound (ms) for the automatic abandonment release call. */
  readonly cleanupTimeoutMs?: number;
}

export interface DaemonSplitWorkflowReconciliation {
  readonly acquisitionId: string;
  readonly lock: CorePullRequestSplitLockEntry | null;
  readonly execution: CorePullRequestSplitExecutionEntry | null;
  readonly runId: string | null;
}

export class DaemonSplitWorkflowAbandonedError extends Error {
  readonly acquisitionId: string;
  readonly releasedAcquisition: boolean;
  readonly cleanupError: unknown;
  readonly originalError: unknown;

  constructor(
    message: string,
    details: {
      readonly acquisitionId: string;
      readonly releasedAcquisition: boolean;
      readonly cleanupError?: unknown;
      readonly cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'DaemonSplitWorkflowAbandonedError';
    this.acquisitionId = details.acquisitionId;
    this.releasedAcquisition = details.releasedAcquisition;
    this.cleanupError = details.cleanupError;
    this.originalError = details.cause;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DEFINITE_NON_COMMIT_KINDS = new Set<string>([
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'failed_precondition',
  'conflict',
  'resource_exhausted',
]);

function isAmbiguousMutationError(error: unknown): boolean {
  if (isRecord(error) && isRecord(error.payload)) {
    const kind = error.payload.kind;
    if (typeof kind === 'string' && DEFINITE_NON_COMMIT_KINDS.has(kind)) {
      return false;
    }
  }
  return true;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSplitWorkflow(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SPLIT_WORKFLOW_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One owner for every call, so calls share one proven-peer session. */
const owner = new AbortController();

function withinBound<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error(`core-daemon did not answer ${label} in time.`));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function resolvedTimeoutMs(
  timeoutMs: number | undefined,
  fallback: number = DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS,
): number {
  if (
    timeoutMs === undefined ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return fallback;
  }
  return timeoutMs;
}

async function withSplitWorkflowClient<T>(
  label: string,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
  callOptions: DaemonSplitWorkflowCallOptions | undefined,
  run: (
    client: Awaited<
      ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
    >['client'],
    signal: AbortSignal,
    deadlineAt: string,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonSplitWorkflow()) {
    throw new Error('The PR split workflow is not routed to core-daemon here.');
  }
  const timeoutMs = resolvedTimeoutMs(callOptions?.timeoutMs);
  const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  return withinBound(
    (async (): Promise<T> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
        throw new Error('core-daemon serves another data root.');
      }
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-split-workflow',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [...grants],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      return run(client, signal, deadlineAt);
    })(),
    signal,
    label,
  );
}

export interface SplitLockStateSnapshotDeps {
  readonly getLocalLocks: () => ReadonlyArray<{
    readonly workspaceId: string;
    readonly worktreeId: string;
  }>;
  readonly hasInFlightExecute: (
    workspaceId: string,
    worktreeId: string,
  ) => boolean;
  readonly readDaemonState?: (
    options?: DaemonSplitWorkflowCallOptions,
  ) => Promise<CorePullRequestSplitLockStateGetResult>;
}

/**
 * Snapshot the combined split-lock state for `github:split-lock-state`.
 *
 * Returns the union of `core-daemon`'s `core.pullRequest.splitWorkflow.lockState.get`
 * result and Electron main's host-local lock mirror (`getSplitLockedWorktrees`),
 * because main also acquires split locks without `splitWorkflow.start` (for
 * temporary-workspace splits and boot reconciliation) and keeps them across
 * renderer reloads. Uses the daemon entry's `executing` flag whenever the
 * daemon reports that worktree, else `hasInFlightExecute`. If the daemon call
 * fails (unhealthy, unreachable, or slow), returns the host-local lock mirror
 * without rejecting (host-local in-memory state, not a backend fallback; zero
 * disk writes).
 */
export async function readSplitLockStateSnapshot(
  deps: SplitLockStateSnapshotDeps,
  options?: DaemonSplitWorkflowCallOptions,
): Promise<SplitLockStateResponse> {
  const readDaemon = deps.readDaemonState ?? readSplitLockStateFromDaemon;
  let daemonLocks: ReadonlyArray<CorePullRequestSplitLockEntry> = [];
  try {
    const state = await readDaemon(options);
    daemonLocks = state.locked;
  } catch {
    // Daemon unavailable or slow: degrade to host-local lock mirror so
    // renderer hydration preserves active local locks without rejecting.
  }

  const merged = new Map<string, SplitLockStateResponse['locked'][number]>();
  for (const entry of daemonLocks) {
    const key = `${entry.workspaceId}\0${entry.worktreeId}`;
    merged.set(key, {
      workspaceId: entry.workspaceId,
      worktreeId: entry.worktreeId,
      executing: entry.executing,
    });
  }
  for (const entry of deps.getLocalLocks()) {
    const key = `${entry.workspaceId}\0${entry.worktreeId}`;
    if (merged.has(key)) {
      continue;
    }
    merged.set(key, {
      workspaceId: entry.workspaceId,
      worktreeId: entry.worktreeId,
      executing: deps.hasInFlightExecute(entry.workspaceId, entry.worktreeId),
    });
  }
  return { locked: Array.from(merged.values()) };
}

export function prepareSplitInputsInDaemon(params: {
  projectId: string;
  worktreeId: string;
}): Promise<CorePullRequestSplitInputs> {
  return withSplitWorkflowClient(
    'the Split PR inputs',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    { timeoutMs: 120000 },
    (client, signal, deadlineAt) =>
      client.instruction('core.pullRequest.splitWorkflow.planInputs', params, {
        signal,
        metadata: { deadlineAt },
      }),
  );
}

export function readSplitLockStateFromDaemon(
  options?: DaemonSplitWorkflowCallOptions,
): Promise<CorePullRequestSplitLockStateGetResult> {
  return withSplitWorkflowClient(
    'the split lock state read',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read],
    options,
    (client, signal, deadlineAt) =>
      client.query(
        'core.pullRequest.splitWorkflow.lockState.get',
        {},
        { signal, metadata: { deadlineAt } },
      ),
  );
}

export async function reconcileSplitWorkflowAcquisitionInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly acquisitionId: string;
  },
  options?: DaemonSplitWorkflowCallOptions,
): Promise<DaemonSplitWorkflowReconciliation> {
  const state = await readSplitLockStateFromDaemon(options);
  const lock =
    state.locked.find(
      (entry) =>
        entry.workspaceId === params.projectId &&
        (entry.acquisitionId === params.acquisitionId ||
          entry.executionAcquisitionId === params.acquisitionId),
    ) ?? null;
  const execution =
    state.activeExecutions.find(
      (entry) =>
        entry.workspaceId === params.projectId &&
        entry.acquisitionId === params.acquisitionId,
    ) ?? null;
  return {
    acquisitionId: params.acquisitionId,
    lock,
    execution,
    runId: execution?.runId ?? lock?.runId ?? null,
  };
}

export function releaseAbandonedSplitWorkflowAcquisitionInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly acquisitionId: string;
  },
  options?: DaemonSplitWorkflowCallOptions,
): Promise<CorePullRequestSplitWorkflowExitResult> {
  return exitSplitWorkflowInDaemon(
    {
      projectId: params.projectId,
      worktreeId: params.worktreeId,
      acquisitionId: params.acquisitionId,
      settled: true,
    },
    {
      timeoutMs: resolvedTimeoutMs(
        options?.timeoutMs,
        DAEMON_SPLIT_WORKFLOW_CLEANUP_TIMEOUT_MS,
      ),
    },
  );
}

async function handleAbandonedAcquisitionError(
  error: unknown,
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly acquisitionId: string;
  },
  dispatched: boolean,
  shouldAutoRelease: boolean,
  cleanupTimeoutMs: number | undefined,
): Promise<never> {
  if (!dispatched || !isAmbiguousMutationError(error)) {
    throw error;
  }
  const message =
    error instanceof Error
      ? error.message
      : isRecord(error) && typeof error.message === 'string'
        ? error.message
        : typeof error === 'string'
          ? error
          : 'Unknown error';
  if (!shouldAutoRelease) {
    throw new DaemonSplitWorkflowAbandonedError(message, {
      acquisitionId: params.acquisitionId,
      releasedAcquisition: false,
      cause: error,
    });
  }
  try {
    await releaseAbandonedSplitWorkflowAcquisitionInDaemon(params, {
      timeoutMs: resolvedTimeoutMs(
        cleanupTimeoutMs,
        DAEMON_SPLIT_WORKFLOW_CLEANUP_TIMEOUT_MS,
      ),
    });
    throw new DaemonSplitWorkflowAbandonedError(message, {
      acquisitionId: params.acquisitionId,
      releasedAcquisition: true,
      cause: error,
    });
  } catch (cleanupError) {
    if (cleanupError instanceof DaemonSplitWorkflowAbandonedError) {
      throw cleanupError;
    }
    throw new DaemonSplitWorkflowAbandonedError(message, {
      acquisitionId: params.acquisitionId,
      releasedAcquisition: false,
      cleanupError,
      cause: error,
    });
  }
}

export async function startSplitWorkflowInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly mode?: CorePullRequestSplitWorkflowMode;
    readonly hostBlockers?: CorePullRequestSplitWorkflowHostBlockers;
    readonly acquisitionId?: string;
  },
  options?: DaemonSplitWorkflowAcquireOptions,
): Promise<CorePullRequestSplitWorkflowStartResult> {
  const acquisitionId = params.acquisitionId ?? randomUUID();
  const shouldAutoRelease =
    options?.releaseOnTimeout ?? params.acquisitionId === undefined;
  let dispatched = false;
  try {
    return await withSplitWorkflowClient(
      'the split workflow start',
      [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      options,
      (client, signal, deadlineAt) => {
        dispatched = true;
        return client.instruction(
          'core.pullRequest.splitWorkflow.start',
          {
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
            ...(params.hostBlockers !== undefined
              ? { hostBlockers: params.hostBlockers }
              : {}),
            acquisitionId,
          },
          { signal, metadata: { deadlineAt } },
        );
      },
    );
  } catch (error) {
    return handleAbandonedAcquisitionError(
      error,
      {
        projectId: params.projectId,
        worktreeId: params.worktreeId,
        acquisitionId,
      },
      dispatched,
      shouldAutoRelease,
      options?.cleanupTimeoutMs,
    );
  }
}

export async function approveSplitWorkflowInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly operation?: string;
    readonly acquisitionId?: string;
  },
  options?: DaemonSplitWorkflowAcquireOptions,
): Promise<CorePullRequestSplitWorkflowApproveResult> {
  const acquisitionId = params.acquisitionId ?? randomUUID();
  const shouldAutoRelease =
    options?.releaseOnTimeout ?? params.acquisitionId === undefined;
  let dispatched = false;
  try {
    return await withSplitWorkflowClient(
      'the split workflow approval',
      [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      options,
      (client, signal, deadlineAt) => {
        dispatched = true;
        return client.instruction(
          'core.pullRequest.splitWorkflow.approve',
          {
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            ...(params.operation !== undefined
              ? { operation: params.operation }
              : {}),
            acquisitionId,
          },
          { signal, metadata: { deadlineAt } },
        );
      },
    );
  } catch (error) {
    return handleAbandonedAcquisitionError(
      error,
      {
        projectId: params.projectId,
        worktreeId: params.worktreeId,
        acquisitionId,
      },
      dispatched,
      shouldAutoRelease,
      options?.cleanupTimeoutMs,
    );
  }
}

export function cancelSplitPrInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly acquisitionId?: string;
  },
  options?: DaemonSplitWorkflowCallOptions,
): Promise<CorePullRequestSplitWorkflowCancelResult> {
  return withSplitWorkflowClient(
    'the split workflow cancel',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    options,
    (client, signal, deadlineAt) =>
      client.instruction(
        'core.pullRequest.splitWorkflow.cancel',
        {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          ...(params.acquisitionId !== undefined
            ? { acquisitionId: params.acquisitionId }
            : {}),
        },
        { signal, metadata: { deadlineAt } },
      ),
  );
}

export function exitSplitWorkflowInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly runId?: string;
    readonly acquisitionId?: string;
    readonly settled?: boolean;
  },
  options?: DaemonSplitWorkflowCallOptions,
): Promise<CorePullRequestSplitWorkflowExitResult> {
  return withSplitWorkflowClient(
    'the split workflow exit',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    options,
    (client, signal, deadlineAt) =>
      client.instruction(
        'core.pullRequest.splitWorkflow.exit',
        {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          ...(params.runId !== undefined ? { runId: params.runId } : {}),
          ...(params.acquisitionId !== undefined
            ? { acquisitionId: params.acquisitionId }
            : {}),
          ...(params.settled !== undefined ? { settled: params.settled } : {}),
        },
        { signal, metadata: { deadlineAt } },
      ),
  );
}

export function discardSplitPrInDaemon(
  params: {
    readonly projectId: string;
    readonly worktreeId: string;
  },
  options?: DaemonSplitWorkflowCallOptions,
): Promise<SplitPrDiscardResponse> {
  return withSplitWorkflowClient(
    'the split map discard',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    options,
    (client, signal, deadlineAt) =>
      client.instruction(
        'core.pullRequest.splitWorkflow.discard',
        {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
        },
        { signal, metadata: { deadlineAt } },
      ),
  );
}
