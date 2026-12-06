import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  ARCHIVE_GRANTS,
  type ArchiveContainerListResult,
  type CanopyCallerDescriptor,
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
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import type { DesktopDomainAdapter } from '../canopy-runtime/desktop-runtime';
import { isAppManagedChatWorkspace } from './paths';

/**
 * Electron main's archived container list on the daemon (CAN-4098). On a
 * selected host main asks the daemon on its own archive read session; the
 * daemon reads the same manifests under the same data root with the reader
 * main uses, and neither purges an expired container nor schedules a
 * measurement. Only a window's or the renderer relay's local desktop caller is
 * routed, and only for a project folder under `workspaces/`: an app-managed
 * chat project, a revision 2 list and an invalid id are answered in process,
 * as is every other caller. A host that isn't selected, a daemon latched or
 * found unreachable, a session that closes under the read, or a read refused
 * for a lapsed lease, lists in process. Any other refusal is the answer.
 */

/** Which hosts list archived containers from the daemon. Windows stays in process. */
export const DAEMON_ARCHIVE_LIST_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonArchiveListRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ARCHIVE_LIST_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/**
 * A project whose archive lives under `workspaces/<id>/` of the daemon's data
 * root. Every app-managed chat project id is kept in process, whether or not
 * main currently files it under `app-workspaces/`.
 */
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

const owner = new AbortController();

async function listOnSession(
  workspaceId: string,
): Promise<ArchiveContainerListResult | null> {
  getElectronDaemonHealth().setConsumerEnabled('archive_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:archive-list-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [ARCHIVE_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  // A daemon that holds no archive read grant for this peer, such as one
  // this app attached to but did not launch, advertises none.
  if (!session.manifest.has('operations', 'core.archive.container.list'))
    return null;
  try {
    return await session.query('core.archive.container.list', {
      workspaceId,
    });
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

/** A project's archived containers: the daemon's answer on a selected host, else `inProcess`. */
export async function listArchivedContainersInDaemon(
  workspaceId: string,
  inProcess: () => Promise<ArchiveContainerListResult>,
): Promise<ArchiveContainerListResult> {
  if (!selectDaemonArchiveListRead()) return inProcess();
  try {
    // An archive or restore main is committing lands before the daemon reads.
    await (
      await import('./archived-containers')
    ).waitForArchivedContainerWrites(workspaceId);
    return (await listOnSession(workspaceId)) ?? (await inProcess());
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('archive_list_reads', reason);
      return inProcess();
    }
    // The list never answers not_found, so one means the session's lease
    // was gone when the daemon took the read.
    if (isNotFound(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** The archive adapter with the local desktop caller's list routed to the daemon where selected. */
export function withDaemonArchiveListRead(
  adapter: DesktopDomainAdapter,
): DesktopDomainAdapter {
  const inProcess = adapter.queries?.['core.archive.container.list'];
  if (!inProcess) return adapter;
  return {
    ...adapter,
    queries: {
      ...adapter.queries,
      'core.archive.container.list': (params, context) => {
        const { workspaceId } = params;
        return isDaemonRoutableCaller(context?.caller) &&
          params.revision === undefined &&
          isProjectFolderId(workspaceId)
          ? listArchivedContainersInDaemon(workspaceId, async () =>
              inProcess(params, context),
            )
          : inProcess(params, context);
      },
    },
  };
}
