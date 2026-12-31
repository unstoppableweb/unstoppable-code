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
  type ArchivedContainerListChangesRequest,
  type ArchivedContainerListChangesResponse,
  type ArchivedContainerReadChangeDiffRequest,
  type ArchivedContainerReadChangeDiffResponse,
  type ArchivedContainerRefreshPullRequestsResponse,
  type ArchivedContainerSummary,
} from '@canopy/desktop-shared/types';
import {
  ARCHIVE_GRANTS,
  type ArchiveChatGetParams,
  type ArchiveChatGetResult,
  type ArchiveContainerListResult,
  type ArchiveWorkEntryListResult,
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
 *
 * `core.archive.chat.get` takes the same route, gate and session (CAN-9908):
 * the daemon reads the archive's committed v2 chat storage without a lease
 * and writes nothing. An archive whose chats are still legacy files is read
 * in process, where its first read migrates it: main stays the archive's
 * only writer. A not_found with an archive code is the answer.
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

/**
 * `read` on the archive read session, or null when the daemon does not
 * advertise `operation` to this peer.
 */
async function readOnSession<Result>(
  operation: `core.archive.${string}`,
  read: (client: ArchiveReadClient) => Promise<Result>,
): Promise<Result | null> {
  const session = (await acquireDaemonArchiveReadSession()).client;
  // A daemon that holds no archive read grant for this peer, such as one
  // this app attached to but did not launch, advertises none.
  if (!session.manifest.has('operations', operation)) return null;
  try {
    return await read(session);
  } catch (error) {
    throw archiveReadSessionFailure(session, error);
  }
}

/** A not_found the operation does not answer: the session's lease was gone. */
function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code !== 'core.archive.container.notFound' &&
    payload.code !== 'core.archive.chat.notFound' &&
    payload.code !== 'core.archive.changes.fileNotFound' &&
    payload.code !== 'core.archive.workEntry.projectNotFound'
  );
}

/** A routed read's daemon answer, or `inProcess` when the daemon serves none. */
async function readInDaemon<Result>(
  workspaceId: string,
  read: () => Promise<Result | null>,
  inProcess: () => Promise<Result>,
): Promise<Result> {
  if (getElectronDaemonHealth().isLatched()) throw unavailableListError();
  try {
    // An archive or restore main is committing lands before the daemon reads.
    await (
      await import('./archived-containers')
    ).waitForArchivedContainerWrites(workspaceId);
    return (await read()) ?? (await inProcess());
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('archive_list_reads', reason);
      throw unavailableListError();
    }
    if (isLapsedLease(error)) throw unavailableListError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** A project's archived containers: the daemon's answer on a selected host, else `inProcess`. */
export async function listArchivedContainersInDaemon(
  workspaceId: string,
  inProcess: () => Promise<ArchiveContainerListResult>,
): Promise<ArchiveContainerListResult> {
  if (!selectDaemonArchiveListRead()) return inProcess();
  // The list never answers not_found, so one means the lease was gone.
  return readInDaemon(
    workspaceId,
    () =>
      readOnSession('core.archive.container.list', (client) =>
        client.query('core.archive.container.list', { workspaceId }),
      ),
    inProcess,
  );
}

/**
 * Probed after main's in-flight archive writes land, so a capture that just
 * published its v2 storage is read on the daemon; a legacy archive is read
 * in process (where main migrates it) even while the daemon is out.
 */
async function archiveChatsAreNative(
  workspaceId: string,
  archiveId: string,
): Promise<boolean> {
  const archives = await import('./archived-containers');
  return archives
    .waitForArchivedContainerWrites(workspaceId)
    .then(() =>
      archives.archivedContainerChatsAreNative(workspaceId, archiveId),
    )
    .catch(() => false);
}

/** An archived chat: the daemon's answer on a selected host for a v2 archive, else `inProcess`. */
export async function readArchivedChatInDaemon(
  params: ArchiveChatGetParams,
  inProcess: () => Promise<ArchiveChatGetResult>,
): Promise<ArchiveChatGetResult> {
  if (!selectDaemonArchiveListRead()) return inProcess();
  const { workspaceId, archiveId, chatId, limit } = params;
  if (!(await archiveChatsAreNative(workspaceId, archiveId)))
    return inProcess();
  return readInDaemon(
    workspaceId,
    () =>
      readOnSession('core.archive.chat.get', (client) =>
        client.query('core.archive.chat.get', {
          workspaceId,
          archiveId,
          chatId,
          limit,
        }),
      ),
    inProcess,
  );
}

/** CAN-9912: live pull requests, from the daemon as the list is; else `inProcess`. */
export function refreshArchivedPullRequestsInDaemon(
  workspaceId: string,
  archiveId: string,
  inProcess: (
    workspaceId: string,
    archiveId: string,
  ) => Promise<ArchivedContainerRefreshPullRequestsResponse>,
): Promise<ArchivedContainerRefreshPullRequestsResponse> {
  const operation = 'core.archive.container.pullRequests.refresh';
  const local = (): Promise<ArchivedContainerRefreshPullRequestsResponse> =>
    inProcess(workspaceId, archiveId);
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(workspaceId))
    return local();
  type Result = ArchivedContainerRefreshPullRequestsResponse;
  const read = (): Promise<Result | null> =>
    readOnSession(operation, async (client) => {
      const { repos, fetchedAt } = await client.query(operation, {
        workspaceId,
        archiveId,
      });
      return { repos, fetchedAt };
    });
  return readInDaemon(workspaceId, read, local);
}

/**
 * CAN-9912: full desktop archived container summaries for a local window's
 * project folder, from the daemon on selected hosts; returns null only when
 * unselected, not a project folder, or unoffered by an attached-only daemon.
 * An outage or lapsed lease is refused unavailable with nothing read locally.
 */
export function listArchivedContainerSummariesInDaemon(
  workspaceId: string,
): Promise<{
  containers: ArchivedContainerSummary[];
  expiredIds: string[];
} | null> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(workspaceId)) {
    return Promise.resolve(null);
  }
  return readInDaemon(
    workspaceId,
    () =>
      readOnSession('core.archive.container.summaries.list', async (client) => {
        const { containers, expiredIds } = await client.query(
          'core.archive.container.summaries.list',
          { workspaceId },
        );
        return { containers, expiredIds };
      }),
    () => Promise.resolve(null),
  );
}

/**
 * CAN-9912: paginated archived Git changed files for a local window's project
 * folder, from the daemon on selected hosts; falls back to `inProcess` only
 * when unselected, not a project folder, or unoffered by an attached daemon.
 */
export function listArchivedContainerChangesInDaemon(
  request: ArchivedContainerListChangesRequest,
  inProcess: () => Promise<ArchivedContainerListChangesResponse>,
): Promise<ArchivedContainerListChangesResponse> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(request.projectId)) {
    return inProcess();
  }
  return readInDaemon(
    request.projectId,
    () =>
      readOnSession('core.archive.container.changes.list', async (client) => {
        const { files, totalCount, nextCursor, truncated } = await client.query(
          'core.archive.container.changes.list',
          {
            workspaceId: request.projectId,
            archiveId: request.containerId,
            ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
        );
        return { files, totalCount, nextCursor, truncated };
      }),
    inProcess,
  );
}

/**
 * CAN-9912: archived Git file diff for a local window's project folder, from
 * the daemon on selected hosts; falls back to `inProcess` only when unselected,
 * not a project folder, or unoffered by an attached daemon.
 */
export function readArchivedContainerChangeDiffInDaemon(
  request: ArchivedContainerReadChangeDiffRequest,
  inProcess: () => Promise<ArchivedContainerReadChangeDiffResponse>,
): Promise<ArchivedContainerReadChangeDiffResponse> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(request.projectId)) {
    return inProcess();
  }
  return readInDaemon(
    request.projectId,
    () =>
      readOnSession(
        'core.archive.container.changeDiff.read',
        async (client) => {
          const {
            oldValue,
            newValue,
            filePath,
            source,
            truncated,
            binary,
            imagePreview,
          } = await client.query('core.archive.container.changeDiff.read', {
            workspaceId: request.projectId,
            archiveId: request.containerId,
            repoId: request.repoId,
            filePath: request.filePath,
          });
          return {
            oldValue,
            newValue,
            filePath,
            source,
            truncated,
            binary,
            ...(imagePreview !== undefined ? { imagePreview } : {}),
          };
        },
      ),
    inProcess,
  );
}

/**
 * CAN-9912 (work-entries:list-archived): a cowork project's archived and
 * deleted Work Entries and its archived legacy chats, from the daemon on the
 * list's gate and session. `inProcess` answers only where the daemon serves
 * none: an unselected host, a daemon that does not advertise the read, or a
 * cowork home whose chats are still legacy files (main reads those, as their
 * only migrator). An outage is unavailable, never read in process; the
 * daemon's projectNotFound is the answer.
 */
export async function listArchivedWorkEntriesInDaemon(
  workspaceId: string,
  inProcess: () => Promise<ArchiveWorkEntryListResult>,
): Promise<ArchiveWorkEntryListResult> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(workspaceId))
    return inProcess();
  try {
    return await readInDaemon(
      workspaceId,
      () =>
        readOnSession('core.archive.workEntry.list', (client) =>
          client.query('core.archive.workEntry.list', { workspaceId }),
        ),
      inProcess,
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.archive.workEntry.legacyChats'
    )
      return inProcess();
    throw error;
  }
}

/**
 * An archived chat read main itself makes for its own desktop, such as App
 * Advisor's archive action (CAN-9908): routed as a window's read is, for a
 * project folder; anything else is read by `inProcess`.
 */
export function readArchivedChatForMain(
  params: ArchiveChatGetParams,
  inProcess: () => Promise<ArchiveChatGetResult>,
): Promise<ArchiveChatGetResult> {
  return isProjectFolderId(params.workspaceId)
    ? readArchivedChatInDaemon(params, inProcess)
    : inProcess();
}

type ArchivedContainerChatOperation =
  | 'core.archive.chat.tab.get'
  | 'core.archive.chat.summaries.list';

/**
 * An archived container's chat read for a window's local caller (CAN-9912):
 * the daemon's answer on a selected host, for a project folder whose archive
 * chats are native v2 storage, else null and the caller reads in process. A
 * legacy archive stays in main, its only writer, which migrates it on that
 * read. On the daemon route an outage is refused as unavailable, never read
 * in process; a tab the daemon cannot project is read in process.
 */
export async function readArchivedContainerChatInDaemon<Result>(
  workspaceId: string,
  archiveId: string,
  operation: ArchivedContainerChatOperation,
  read: (client: ArchiveReadClient) => Promise<Result>,
): Promise<Result | null> {
  if (
    !selectDaemonArchiveListRead() ||
    !isProjectFolderId(workspaceId) ||
    !(await archiveChatsAreNative(workspaceId, archiveId))
  )
    return null;
  try {
    return await readInDaemon<Result | null>(
      workspaceId,
      () => readOnSession(operation, read),
      () => Promise.resolve(null),
    );
  } catch (error) {
    // A stored tab the daemon cannot project is read in process.
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.archive.chat.unportable'
    )
      return null;
    throw error;
  }
}

/** The archive adapter with the local desktop caller's list and chat reads routed to the daemon where selected. */
export function withDaemonArchiveListRead(
  adapter: DesktopDomainAdapter,
): DesktopDomainAdapter {
  const inProcess = adapter.queries?.['core.archive.container.list'];
  const chatInProcess = adapter.queries?.['core.archive.chat.get'];
  if (!inProcess && !chatInProcess) return adapter;
  return {
    ...adapter,
    queries: {
      ...adapter.queries,
      ...(inProcess && {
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
      }),
      ...(chatInProcess && {
        'core.archive.chat.get': (params, context) =>
          isDaemonRoutableCaller(context?.caller)
            ? readArchivedChatForMain(params, async () =>
                chatInProcess(params, context),
              )
            : chatInProcess(params, context),
      }),
    },
  };
}
