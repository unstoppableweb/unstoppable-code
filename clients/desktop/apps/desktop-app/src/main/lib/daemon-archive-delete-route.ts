import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  ARCHIVE_GRANTS,
  ArchiveContainerDeleteResultSchema,
  type ArchiveContainerDeleteResult,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  isReservedProjectId,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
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
 * CAN-9912: Electron main's daemon-access client for permanent archived
 * container deletion (`core.archive.container.delete`, covering
 * `archived-containers:delete`, row 72).
 *
 * Kept unwired from `ipc/archived-containers.ts` while `archived_containers`
 * stays `transitionOwner: legacy` and PRs `#14621` (archive host-Git / I/O)
 * and `#12932` (chat-search) remain open. Once those blockers land and
 * `archived_containers` transitions to `daemon`, apply the wiring hunk in the
 * PR description to connect `ipc/archived-containers.ts:838`.
 */

/** Platforms that route archived container deletion to core-daemon once ownership flips. */
export const DAEMON_ARCHIVE_DELETE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Default request deadline for archived container deletion. */
export const ARCHIVE_DELETE_DEADLINE_MS = 30_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Whether this host selects daemon-served archived container deletion:
 * requires both the platform flag (`win32: true`) and compiled storage
 * ownership assigning `archived_containers` to `daemon`.
 */
export function selectDaemonArchiveDelete(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ARCHIVE_DELETE_PLATFORMS[platform] === true &&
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
    workspaceId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    !isAppManagedChatWorkspace(workspaceId)
  );
}

function unavailableArchiveDeleteError(
  retryKind: 'same_request' | 'same_idempotency_key' = 'same_request',
  idempotencyKey?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      retryKind === 'same_idempotency_key'
        ? "The app's background service lost contact while deleting; the deletion may have completed. Try again in a moment."
        : "The app's background service is unavailable. Try again in a moment.",
    ...(idempotencyKey !== undefined ? { details: { idempotencyKey } } : {}),
    retry: { kind: retryKind },
  });
}

type ArchiveDeleteConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type ArchiveDeleteClient = ArchiveDeleteConnection['client'];
const owner = new AbortController();

async function acquireDaemonArchiveDeleteSession(): Promise<ArchiveDeleteConnection> {
  getElectronDaemonHealth().setConsumerEnabled('archive_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:archive-delete',
    authorityId,
    interfaceKind: 'desktop',
    grants: [ARCHIVE_GRANTS.write],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

/**
 * Only the daemon's code-free lease-required refusal is a pre-dispatch lease
 * lapse; `core.archive.container.notFound` and other domain errors pass through.
 */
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

/**
 * Lease-fenced refusals occur after the daemon may already have started or
 * committed the keyed deletion; match all three real control-plane payloads
 * (`cancelled` for release, `not_found` for eviction, `failed_precondition`
 * for movement) and surface them as `unavailable` with `same_idempotency_key`
 * so callers never misread them as container not found or domain failure.
 */
function isFencedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (!payload || payload.code !== undefined) return false;
  return (
    (payload.kind === 'cancelled' &&
      payload.message === DAEMON_LEASE_FENCED_MESSAGES.released) ||
    (payload.kind === 'not_found' &&
      payload.message === DAEMON_LEASE_FENCED_MESSAGES.evicted) ||
    (payload.kind === 'failed_precondition' &&
      payload.message === DAEMON_LEASE_FENCED_MESSAGES.moved)
  );
}

async function runArchiveDeleteOnDaemon(
  idempotencyKey: string,
  run: (client: ArchiveDeleteClient) => Promise<ArchiveContainerDeleteResult>,
): Promise<ArchiveContainerDeleteResult> {
  if (getElectronDaemonHealth().isLatched()) {
    throw unavailableArchiveDeleteError('same_request');
  }
  let dispatched = false;
  try {
    const session = (await acquireDaemonArchiveDeleteSession()).client;
    if (!session.manifest.has('operations', 'core.archive.container.delete')) {
      throw unavailableArchiveDeleteError('same_request');
    }
    try {
      dispatched = true;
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
      throw unavailableArchiveDeleteError(
        dispatched ? 'same_idempotency_key' : 'same_request',
        dispatched ? idempotencyKey : undefined,
      );
    }
    if (isLapsedLease(error)) {
      throw unavailableArchiveDeleteError('same_request');
    }
    if (isFencedLease(error)) {
      throw unavailableArchiveDeleteError(
        'same_idempotency_key',
        idempotencyKey,
      );
    }
    if (error instanceof CanopyClientError) {
      const payload =
        error.payload.retry.kind === 'same_idempotency_key' &&
        error.payload.details === undefined
          ? { ...error.payload, details: { idempotencyKey } }
          : error.payload;
      throw new CanopyOperationError(payload, error);
    }
    throw error;
  }
}

/**
 * Deletes an unlocked archived container via `core.archive.container.delete` on
 * `core-daemon`, or returns `null` when unselected (platform/ownership) or not
 * a project folder. Requires a caller-owned `idempotencyKey` so retries keep
 * the original key instead of minting a fresh UUID. Once selected under daemon
 * ownership, fails closed with `unavailable` when unadvertised, latched,
 * unreachable, or on lapsed/fenced lease so Electron main never acts as a
 * second writer.
 */
export async function deleteArchivedContainerInDaemon(params: {
  readonly workspaceId: string;
  readonly archiveId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly deadlineMs?: number;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<ArchiveContainerDeleteResult | null> {
  if (
    !selectDaemonArchiveDelete(params.ownership) ||
    !isProjectFolderId(params.workspaceId)
  ) {
    return null;
  }
  if (
    params.idempotencyKey.trim().length === 0 ||
    params.idempotencyKey.length > 512
  ) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message:
        'An idempotency key is required for archived container deletion.',
      retry: { kind: 'never' },
    });
  }
  const { idempotencyKey } = params;
  const deadlineMs = params.deadlineMs ?? ARCHIVE_DELETE_DEADLINE_MS;
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const result = await runArchiveDeleteOnDaemon(idempotencyKey, (client) =>
    client.instruction(
      'core.archive.container.delete',
      {
        workspaceId: params.workspaceId,
        archiveId: params.archiveId,
        expectedRevision: params.expectedRevision,
        _meta: {
          idempotencyKey,
          deadlineAt,
        },
      },
      {
        metadata: {
          idempotencyKey,
          deadlineAt,
        },
      },
    ),
  );
  return ArchiveContainerDeleteResultSchema.parse(result);
}
