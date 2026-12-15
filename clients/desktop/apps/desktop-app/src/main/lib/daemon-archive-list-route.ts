import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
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
 * as is every other caller. A host that isn't selected lists in process, as
 * does a daemon that advertises no list to this peer (one this app attached to
 * but did not launch). A daemon latched or found unreachable, a session that
 * closes under the read, or a read refused for a lapsed lease is refused as
 * unavailable, and nothing is listed in process (CAN-9913 PR 7.11c). Any
 * other refusal is the answer.
 */

/** Which hosts list archived containers from the daemon. */
export const DAEMON_ARCHIVE_LIST_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001); an attached desktop is no peer and falls back pre-send.
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a host the table selects. */
export function selectDaemonArchiveListRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_ARCHIVE_LIST_READ_PLATFORMS[platform] === true
  );
}

// No code: core.archive.container.list declares none for an outage, and the
// dispatcher answers an undeclared one as internal.
function unavailableListError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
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

type ArchiveConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type ArchiveReadClient = ArchiveConnection['client'];
const owner = new AbortController();

/** Stable, distinct connection keys isolate each execution slot from the
 * container list and from the other slot. All have only core.archive.read. */
export async function acquireDaemonArchiveReadSession(
  slot?: number,
): Promise<ArchiveConnection> {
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
    clientInstanceId:
      slot === undefined
        ? 'electron-main:archive-list-reads'
        : `electron-main:archive-execution-reads-${slot}`,
    authorityId,
    interfaceKind: 'desktop',
    grants: [ARCHIVE_GRANTS.read],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

/** A read's failure; one whose session closed under it is unreachable. */
export function archiveReadSessionFailure(
  session: Pick<ArchiveReadClient, 'signal'>,
  error: unknown,
): unknown {
  return session.signal.aborted && !owner.signal.aborted
    ? markUnreachable(error, 'connection_lost')
    : error;
}

async function listOnSession(
  workspaceId: string,
): Promise<ArchiveContainerListResult | null> {
  const session = (await acquireDaemonArchiveReadSession()).client;
  // A daemon that holds no archive read grant for this peer, such as one
  // this app attached to but did not launch, advertises none.
  if (!session.manifest.has('operations', 'core.archive.container.list'))
    return null;
  try {
    return await session.query('core.archive.container.list', {
      workspaceId,
    });
  } catch (error) {
    throw archiveReadSessionFailure(session, error);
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
  if (getElectronDaemonHealth().isLatched()) throw unavailableListError();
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
      throw unavailableListError();
    }
    // The list never answers not_found, so one means the session's lease
    // was gone when the daemon took the read.
    if (isNotFound(error)) throw unavailableListError();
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
