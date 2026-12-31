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

export const DAEMON_SPLIT_WORKFLOW_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS = 15_000;

export const DAEMON_SPLIT_WORKFLOW_CLEANUP_TIMEOUT_MS = 5_000;

export interface DaemonSplitWorkflowCallOptions {
  readonly timeoutMs?: number;
}

export interface DaemonSplitWorkflowAcquireOptions {
  readonly releaseOnTimeout?: boolean;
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

export function selectDaemonSplitWorkflow(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SPLIT_WORKFLOW_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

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
  const timeoutMs =
    callOptions?.timeoutMs ?? DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS;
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

export async function readSplitLockStateSnapshot(
  deps: SplitLockStateSnapshotDeps,
  options?: DaemonSplitWorkflowCallOptions,
): Promise<SplitLockStateResponse> {
  const readDaemon = deps.readDaemonState ?? readSplitLockStateFromDaemon;
  let daemonLocks: ReadonlyArray<CorePullRequestSplitLockEntry> = [];
  try {
    const state = await readDaemon(options);
    daemonLocks = state.locked;
  } catch {}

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

function releaseAbandonedSplitWorkflowAcquisitionInDaemon(params: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly acquisitionId: string;
}): Promise<CorePullRequestSplitWorkflowExitResult> {
  return exitSplitWorkflowInDaemon(
    {
      projectId: params.projectId,
      worktreeId: params.worktreeId,
      acquisitionId: params.acquisitionId,
      settled: true,
    },
    { timeoutMs: DAEMON_SPLIT_WORKFLOW_CLEANUP_TIMEOUT_MS },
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
    await releaseAbandonedSplitWorkflowAcquisitionInDaemon(params);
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
      undefined,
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
    );
  }
}

export async function approveSplitWorkflowInDaemon(params: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly operation?: string;
}): Promise<CorePullRequestSplitWorkflowApproveResult> {
  const acquisitionId = randomUUID();
  let dispatched = false;
  try {
    return await withSplitWorkflowClient(
      'the split workflow approval',
      [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      undefined,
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
      true,
    );
  }
}

export function cancelSplitPrInDaemon(params: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<CorePullRequestSplitWorkflowCancelResult> {
  return withSplitWorkflowClient(
    'the split workflow cancel',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    undefined,
    (client, signal, deadlineAt) =>
      client.instruction(
        'core.pullRequest.splitWorkflow.cancel',
        {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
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
  options?: DaemonSplitWorkflowCallOptions & {
    readonly assertCanRemove?: () => void;
  },
): Promise<SplitPrDiscardResponse> {
  return withSplitWorkflowClient(
    'the split map discard',
    [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
    options,
    (client, signal, deadlineAt) => {
      options?.assertCanRemove?.();
      return client.instruction(
        'core.pullRequest.splitWorkflow.discard',
        {
          projectId: params.projectId,
          worktreeId: params.worktreeId,
        },
        { signal, metadata: { deadlineAt } },
      );
    },
  );
}
