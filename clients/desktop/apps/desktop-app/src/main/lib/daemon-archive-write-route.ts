import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  ARCHIVE_GRANTS,
  type ArchiveContainerSummary,
  type CanopyCallerDescriptor,
  type CoreArchiveContainerRestoreResult,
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
import { isAppManagedChatWorkspace } from './paths';

/*
 * CAN-9912: Electron main's daemon-access client for archived container writes
 * (`core.archive.container.update` and `core.archive.container.restore`).
 *
 * Kept unwired from `ipc/archived-containers.ts` and `core-archive-adapter.ts`
 * while #14621 is open and `archived_containers` remains `transitionOwner: legacy`
 * (Electron main stays the single writer of `container.json`). Once `archived_containers`
 * flips to `daemon` and #14621 merges, the wiring hunk in the PR description
 * connects the desktop handlers to these helpers.
 */

/** Platforms that route archived container writes to core-daemon once ownership flips. */
export const DAEMON_ARCHIVE_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Whether this host selects daemon-served archive writes: requires both the
 * platform flag (`win32: true`) and compiled storage ownership assigning
 * `archived_containers` to `daemon`.
 */
export function selectDaemonArchiveWrite(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ARCHIVE_WRITE_PLATFORMS[platform] === true &&
    evaluateStorageWrite('archived_containers', 'daemon', ownership).allowed
  );
}

function isProjectFolderId(workspaceId: unknown): workspaceId is string {
  return (
    isValidId(workspaceId) &&
    !isReservedProjectId(workspaceId) &&
    workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    !isAppManagedChatWorkspace(workspaceId)
  );
}

function unavailableArchiveWriteError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

type ArchiveWriteConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type ArchiveWriteClient = ArchiveWriteConnection['client'];
const owner = new AbortController();

async function acquireDaemonArchiveWriteSession(): Promise<ArchiveWriteConnection> {
  getElectronDaemonHealth().setConsumerEnabled('archive_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:archive-writes',
    authorityId,
    interfaceKind: 'desktop',
    grants: [ARCHIVE_GRANTS.write],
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

async function runArchiveWriteOnDaemon<Result>(
  operation: 'core.archive.container.update' | 'core.archive.container.restore',
  run: (client: ArchiveWriteClient) => Promise<Result>,
): Promise<Result | null> {
  if (getElectronDaemonHealth().isLatched()) {
    throw unavailableArchiveWriteError();
  }
  try {
    const session = (await acquireDaemonArchiveWriteSession()).client;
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
      getElectronDaemonHealth().noteFallback('archive_list_reads', reason);
      throw unavailableArchiveWriteError();
    }
    if (isLapsedLease(error)) throw unavailableArchiveWriteError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Updates an archived container's lock state via `core.archive.container.update`
 * on `core-daemon`, or returns `null` when not selected (platform/ownership/non-project
 * folder) or when the daemon does not advertise the operation to this peer.
 */
export async function updateArchivedContainerLockInDaemon(params: {
  readonly workspaceId: string;
  readonly archiveId: string;
  readonly locked: boolean;
  readonly idempotencyKey?: string;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<{ readonly container: ArchiveContainerSummary } | null> {
  if (
    !selectDaemonArchiveWrite(params.ownership) ||
    !isProjectFolderId(params.workspaceId)
  ) {
    return null;
  }
  return runArchiveWriteOnDaemon('core.archive.container.update', (client) =>
    client.instruction('core.archive.container.update', {
      workspaceId: params.workspaceId,
      archiveId: params.archiveId,
      locked: params.locked,
      _meta: { idempotencyKey: params.idempotencyKey ?? randomUUID() },
    }),
  );
}

/**
 * Restores an archived container via `core.archive.container.restore` on
 * `core-daemon`, or returns `null` when not selected (platform/ownership/non-project
 * folder) or when the daemon does not advertise the operation to this peer.
 */
export async function restoreArchivedContainerInDaemon(params: {
  readonly workspaceId: string;
  readonly archiveId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey?: string;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreArchiveContainerRestoreResult | null> {
  if (
    !selectDaemonArchiveWrite(params.ownership) ||
    !isProjectFolderId(params.workspaceId)
  ) {
    return null;
  }
  return runArchiveWriteOnDaemon('core.archive.container.restore', (client) =>
    client.instruction('core.archive.container.restore', {
      archiveId: params.archiveId,
      expectedRevision: params.expectedRevision,
      destinationScope: { workspaceId: params.workspaceId },
      conflictPolicy: 'fail',
      _meta: { idempotencyKey: params.idempotencyKey ?? randomUUID() },
    }),
  );
}
