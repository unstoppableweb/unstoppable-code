import { getDataDir, isSameDataRoot } from './paths';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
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
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/*
 * CAN-9912: Electron main's daemon-access client for worktree archive recovery
 * (`core.worktree.recovery.{list,resolve,finish,setAside}`).
 *
 * Every desktop platform reads recovery evidence on the daemon. Mutations
 * additionally require the compiled W5 write authorities below.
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

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Whether this host selects daemon-served worktree recovery: requires both the
 * platform flag (`win32: true`) and compiled storage ownership assigning
 * `archive_recovery_receipts`, `w5_quarantined_lifecycles`, and
 * `w5_destructive_lifecycles` to `daemon`.
 */
export function selectDaemonWorktreeRecovery(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORKTREE_RECOVERY_PLATFORMS[platform] === true &&
    evaluateStorageWrite('archive_recovery_receipts', 'daemon', ownership)
      .allowed &&
    evaluateStorageWrite('w5_quarantined_lifecycles', 'daemon', ownership)
      .allowed &&
    evaluateStorageWrite('w5_destructive_lifecycles', 'daemon', ownership)
      .allowed
  );
}

function unavailableWorktreeRecoveryError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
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
    throw unavailableWorktreeRecoveryError();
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
      throw unavailableWorktreeRecoveryError();
    }
    if (isLapsedLease(error)) throw unavailableWorktreeRecoveryError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export interface DaemonWorktreeRecoveryCallOptions {
  readonly deadlineMs?: number;
  readonly ownership?: readonly StorageOwnershipRow[];
}

/**
 * Lists stranded worktree archive recovery entries via
 * `core.worktree.recovery.list` on `core-daemon`, or returns `null` when
 * unselected or unadvertised.
 */
export async function listWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryListParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryListResult | null> {
  const platform = hostPlatform();
  if (!platform || !DAEMON_WORKTREE_RECOVERY_PLATFORMS[platform]) return null;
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
 * `core.worktree.recovery.resolve` on `core-daemon`, or returns `null` when
 * unselected or unadvertised.
 */
export async function resolveWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryResolveParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryResolveResult | null> {
  if (!selectDaemonWorktreeRecovery(options?.ownership)) return null;
  const deadlineMs = options?.deadlineMs ?? WORKTREE_RECOVERY_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.resolve',
    (client) =>
      client.instruction('core.worktree.recovery.resolve', params, {
        metadata: {
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        },
      }),
  );
  return result === null
    ? null
    : WorktreeRecoveryResolveResultSchema.parse(result);
}

/**
 * Finishes a committed or interrupted worktree archive via
 * `core.worktree.recovery.finish` on `core-daemon`, or returns `null` when
 * unselected or unadvertised.
 */
export async function finishWorktreeRecoveryInDaemon(
  params: WorktreeRecoveryFinishParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoveryFinishResult | null> {
  if (!selectDaemonWorktreeRecovery(options?.ownership)) return null;
  const deadlineMs = options?.deadlineMs ?? WORKTREE_RECOVERY_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.finish',
    (client) =>
      client.instruction('core.worktree.recovery.finish', params, {
        metadata: {
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        },
      }),
  );
  return result === null
    ? null
    : WorktreeRecoveryFinishResultSchema.parse(result);
}

/**
 * Sets a reviewed readable worktree archive journal record aside via
 * `core.worktree.recovery.setAside` on `core-daemon`, or returns `null` when
 * unselected or unadvertised.
 */
export async function setAsideWorktreeRecoveryInDaemon(
  params: WorktreeRecoverySetAsideParams,
  options?: DaemonWorktreeRecoveryCallOptions,
): Promise<WorktreeRecoverySetAsideResult | null> {
  if (!selectDaemonWorktreeRecovery(options?.ownership)) return null;
  const deadlineMs = options?.deadlineMs ?? WORKTREE_RECOVERY_DEADLINE_MS;
  const result = await runWorktreeRecoveryOnDaemon(
    'core.worktree.recovery.setAside',
    (client) =>
      client.instruction('core.worktree.recovery.setAside', params, {
        metadata: {
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        },
      }),
  );
  return result === null
    ? null
    : WorktreeRecoverySetAsideResultSchema.parse(result);
}
