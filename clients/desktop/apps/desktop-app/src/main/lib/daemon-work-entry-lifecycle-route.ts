import { randomUUID } from 'node:crypto';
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
  CoreWorkEntryCreateResultSchema,
  CoreWorkEntryDeleteResultSchema,
  CoreWorkEntryUpdateResultSchema,
  type CanopyCallerDescriptor,
  type CoreWorkEntryCreateResult,
  type CoreWorkEntryDeleteResult,
  type CoreWorkEntryUpdateResult,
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
 * CAN-9912: Electron main's daemon-access client for Work Entry lifecycle
 * writes (`core.workEntry.create`, full `core.workEntry.update` with
 * title/status + activity watermark, and `core.workEntry.delete`).
 *
 * Kept unwired from `ipc/work-entries.ts` while `work_entries` stays
 * `transitionOwner: legacy`, `#12932` folds `daemon-host.ts` + chat/agent
 * ownership, and the archive lock / runtime-start reservation / teardown
 * ports remain in Electron main. Once those blockers land, apply the wiring
 * hunk in the PR description to connect `ipc/work-entries.ts`.
 */

/** Platforms that route Work Entry lifecycle writes to core-daemon once ownership flips. */
export const DAEMON_WORK_ENTRY_LIFECYCLE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Default request deadline for lifecycle mutations. */
export const WORK_ENTRY_LIFECYCLE_DEADLINE_MS = 10_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Whether this host selects daemon-served Work Entry lifecycle writes:
 * requires both the platform flag (`win32: true`) and compiled storage
 * ownership assigning `work_entries` to `daemon`.
 */
export function selectDaemonWorkEntryLifecycle(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORK_ENTRY_LIFECYCLE_PLATFORMS[platform] === true &&
    evaluateStorageWrite('work_entries', 'daemon', ownership).allowed
  );
}

function unavailableWorkEntryLifecycleError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

type LifecycleConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type LifecycleClient = LifecycleConnection['client'];
const owner = new AbortController();

async function acquireDaemonWorkEntryLifecycleSession(): Promise<LifecycleConnection> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:work-entry-lifecycle',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workEntry.write'],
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

async function runWorkEntryLifecycleOnDaemon<Result>(
  operation:
    | 'core.workEntry.create'
    | 'core.workEntry.update'
    | 'core.workEntry.delete',
  run: (client: LifecycleClient) => Promise<Result>,
): Promise<Result | null> {
  if (getElectronDaemonHealth().isLatched()) {
    throw unavailableWorkEntryLifecycleError();
  }
  try {
    const session = (await acquireDaemonWorkEntryLifecycleSession()).client;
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
      throw unavailableWorkEntryLifecycleError();
    }
    if (isLapsedLease(error)) throw unavailableWorkEntryLifecycleError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Creates a Work Entry via `core.workEntry.create` on `core-daemon`, or
 * returns `null` when not selected (platform/ownership) or unadvertised.
 */
export async function createWorkEntryOnDaemon(params: {
  readonly workspaceId: string;
  readonly entryId?: string;
  readonly title?: string;
  readonly sidebarItemGroupId?: string;
  readonly idempotencyKey?: string;
  readonly deadlineMs?: number;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreWorkEntryCreateResult | null> {
  if (!selectDaemonWorkEntryLifecycle(params.ownership)) return null;
  const deadlineMs = params.deadlineMs ?? WORK_ENTRY_LIFECYCLE_DEADLINE_MS;
  const result = await runWorkEntryLifecycleOnDaemon(
    'core.workEntry.create',
    (client) =>
      client.instruction(
        'core.workEntry.create',
        {
          workspaceId: params.workspaceId,
          ...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.sidebarItemGroupId !== undefined
            ? { sidebarItemGroupId: params.sidebarItemGroupId }
            : {}),
        },
        {
          metadata: {
            idempotencyKey: params.idempotencyKey ?? randomUUID(),
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          },
        },
      ),
  );
  return result === null ? null : CoreWorkEntryCreateResultSchema.parse(result);
}

/**
 * Applies a full Work Entry update (title, status, and/or pinned) via
 * `core.workEntry.update` on `core-daemon`, or returns `null` when not
 * selected (platform/ownership) or unadvertised.
 */
export async function updateWorkEntryLifecycleOnDaemon(params: {
  readonly workspaceId: string;
  readonly entryId: string;
  readonly title?: string | null;
  readonly status?: 'active' | 'done';
  readonly pinned?: boolean;
  readonly idempotencyKey?: string;
  readonly deadlineMs?: number;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreWorkEntryUpdateResult | null> {
  if (!selectDaemonWorkEntryLifecycle(params.ownership)) return null;
  const deadlineMs = params.deadlineMs ?? WORK_ENTRY_LIFECYCLE_DEADLINE_MS;
  const result = await runWorkEntryLifecycleOnDaemon(
    'core.workEntry.update',
    (client) =>
      client.instruction(
        'core.workEntry.update',
        {
          workspaceId: params.workspaceId,
          entryId: params.entryId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
        },
        {
          metadata: {
            idempotencyKey: params.idempotencyKey ?? randomUUID(),
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          },
        },
      ),
  );
  return result === null ? null : CoreWorkEntryUpdateResultSchema.parse(result);
}

/**
 * Deletes/archives a Work Entry via `core.workEntry.delete` on `core-daemon`,
 * or returns `null` when not selected (platform/ownership) or unadvertised.
 */
export async function deleteWorkEntryOnDaemon(params: {
  readonly workspaceId: string;
  readonly entryId: string;
  readonly lockAfterArchive?: boolean;
  readonly idempotencyKey?: string;
  readonly deadlineMs?: number;
  readonly ownership?: readonly StorageOwnershipRow[];
}): Promise<CoreWorkEntryDeleteResult | null> {
  if (!selectDaemonWorkEntryLifecycle(params.ownership)) return null;
  const deadlineMs = params.deadlineMs ?? WORK_ENTRY_LIFECYCLE_DEADLINE_MS;
  const result = await runWorkEntryLifecycleOnDaemon(
    'core.workEntry.delete',
    (client) =>
      client.instruction(
        'core.workEntry.delete',
        {
          workspaceId: params.workspaceId,
          entryId: params.entryId,
          ...(params.lockAfterArchive === true
            ? { lockAfterArchive: true }
            : {}),
        },
        {
          metadata: {
            idempotencyKey: params.idempotencyKey ?? randomUUID(),
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          },
        },
      ),
  );
  return result === null ? null : CoreWorkEntryDeleteResultSchema.parse(result);
}
