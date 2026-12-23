import { getDataDir, isSameDataRoot } from './paths';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WorktreeRecoveryFinishResultSchema,
  WorktreeRecoveryListResultSchema,
  WorktreeRecoveryResolveResultSchema,
  WorktreeRecoverySetAsideResultSchema,
  type CanopyCallerDescriptor,
  type WorktreeRecoveryFinishParams,
  type WorktreeRecoveryFinishResult,
  type WorktreeRecoveryListParams,
  type WorktreeRecoveryListResult,
  type WorktreeRecoveryResolveParams,
  type WorktreeRecoveryResolveResult,
  type WorktreeRecoverySetAsideParams,
  type WorktreeRecoverySetAsideResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/*
 * CAN-9912: Electron main's daemon-access client for worktree archive recovery
 * (`core.worktree.recovery.{list,resolve,finish,setAside}`).
 *
 * Daemon admission and desktop W5 effect ownership are independent.
 */
export const DAEMON_WORKTREE_RECOVERY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Default wire deadline for worktree recovery RPCs (ms). */
export const WORKTREE_RECOVERY_DEADLINE_MS = 30_000;

/**
 * Wire deadline for the reviewed mutations (ms). The desktop effect runs to
 * completion once started (Git cleanup, checkout removal), so a short
 * deadline would report a finished recovery as failed. Matches the daemon's
 * owner-request cap.
 */
export const WORKTREE_RECOVERY_MUTATION_DEADLINE_MS = 300_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorktreeRecovery(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_WORKTREE_RECOVERY_PLATFORMS[platform];
}

function unavailableWorktreeRecoveryError(
  operation?: WorktreeRecoveryOperation,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: {
      kind:
        operation === 'core.worktree.recovery.list' ? 'same_request' : 'never',
    },
  });
}

type RecoveryConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type RecoveryClient = RecoveryConnection['client'];
const owner = new AbortController();

async function acquireDaemonWorktreeRecoverySession(): Promise<RecoveryConnection> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_reads', true);
  let authorityId: string;
  try {
    const context = await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      throw unavailableWorktreeRecoveryError();
    authorityId = context.authorityId;
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-recovery',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.worktree.read', 'core.worktree.write'],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

type WorktreeRecoveryOperation =
  | 'core.worktree.recovery.list'
  | 'core.worktree.recovery.resolve'
  | 'core.worktree.recovery.finish'
  | 'core.worktree.recovery.setAside';

async function runWorktreeRecoveryOnDaemon<Result>(
  operation: WorktreeRecoveryOperation,
  run: (client: RecoveryClient) => Promise<Result>,
): Promise<Result | null> {
  if (getElectronDaemonHealth().isLatched()) {
    throw unavailableWorktreeRecoveryError(operation);
  }
  try {
    const session = (await acquireDaemonWorktreeRecoverySession()).client;
    if (!session.manifest.has('operations', operation)) return null;
    try {
      return await run(session);
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_reads', reason);
      throw unavailableWorktreeRecoveryError(operation);
    }
    // Only the list is a read; a decision whose lease ended may have applied.
    if (
      isLapsedLease(error) ||
      (operation === 'core.worktree.recovery.list' && isReadLeaseLost(error))
    )
      throw unavailableWorktreeRecoveryError(operation);
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export interface DaemonWorktreeRecoveryCallOptions {
  readonly deadlineMs?: number;
}

/**
 * Lists stranded worktree archive recovery entries via
 * `core.worktree.recovery.list` on `core-daemon`, or null when unavailable in the manifest.
 */
export async function listWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryListParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryListResult | null> {
  if (!selectDaemonWorktreeRecovery()) return null;
  const deadlineMs = options?.deadlineMs ?? WORKTREE_RECOVERY_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.list',
    (client) =>
      client.query('core.worktree.recovery.list', params, {
        metadata: {
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        },
      }),
  );
  return result === null
    ? null
    : WorktreeRecoveryListResultSchema.parse(result);
}

/**
 * Resolves a reviewed worktree archive recovery entry via
 * `core.worktree.recovery.resolve` on `core-daemon`.
 */
export async function resolveWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryResolveParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryResolveResult> {
  if (!selectDaemonWorktreeRecovery()) throw unavailableWorktreeRecoveryError();
  const deadlineMs =
    options?.deadlineMs ?? WORKTREE_RECOVERY_MUTATION_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.resolve',
    async (client) => {
      const { withPendingRecoveryReview } =
        await import('./worktree-recovery-owner');
      return withPendingRecoveryReview(
        { action: 'owner.worktree.recovery.resolve', params },
        deadlineMs,
        (deadlineAt) =>
          client.instruction('core.worktree.recovery.resolve', params, {
            metadata: { deadlineAt },
          }),
      );
    },
  );
  if (result === null) throw unavailableWorktreeRecoveryError();
  return WorktreeRecoveryResolveResultSchema.parse(result);
}

/**
 * Finishes a committed or interrupted worktree archive via
 * `core.worktree.recovery.finish` on `core-daemon`.
 */
export async function finishWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryFinishParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryFinishResult> {
  if (!selectDaemonWorktreeRecovery()) throw unavailableWorktreeRecoveryError();
  const deadlineMs =
    options?.deadlineMs ?? WORKTREE_RECOVERY_MUTATION_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.finish',
    async (client) => {
      const { withPendingRecoveryReview } =
        await import('./worktree-recovery-owner');
      return withPendingRecoveryReview(
        { action: 'owner.worktree.recovery.finish', params },
        deadlineMs,
        (deadlineAt) =>
          client.instruction('core.worktree.recovery.finish', params, {
            metadata: { deadlineAt },
          }),
      );
    },
  );
  if (result === null) throw unavailableWorktreeRecoveryError();
  return WorktreeRecoveryFinishResultSchema.parse(result);
}

/**
 * Sets a reviewed readable worktree archive journal record aside via
 * `core.worktree.recovery.setAside` on `core-daemon`.
 */
export async function setAsideWorktreeRecoveryInDaemon(
  params: WorktreeRecoverySetAsideParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoverySetAsideResult> {
  if (!selectDaemonWorktreeRecovery()) throw unavailableWorktreeRecoveryError();
  const deadlineMs =
    options?.deadlineMs ?? WORKTREE_RECOVERY_MUTATION_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.setAside',
    async (client) => {
      const { withPendingRecoveryReview } =
        await import('./worktree-recovery-owner');
      return withPendingRecoveryReview(
        { action: 'owner.worktree.recovery.setAside', params },
        deadlineMs,
        (deadlineAt) =>
          client.instruction('core.worktree.recovery.setAside', params, {
            metadata: { deadlineAt },
          }),
      );
    },
  );
  if (result === null) throw unavailableWorktreeRecoveryError();
  return WorktreeRecoverySetAsideResultSchema.parse(result);
}
