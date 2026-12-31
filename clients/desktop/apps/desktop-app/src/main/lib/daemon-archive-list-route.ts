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

export const DAEMON_ARCHIVE_LIST_READ_PLATFORMS: Readonly<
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

export function selectDaemonArchiveListRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_ARCHIVE_LIST_READ_PLATFORMS[platform] === true
  );
}

function unavailableListError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function unservedArchiveRead(
  operation: ArchiveOperation,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service is from another version and can't read archives. Restart the app and try again.",
    details: { operation },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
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

type ArchiveConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type ArchiveReadClient = ArchiveConnection['client'];
type ArchiveOperation = `core.archive.${string}`;
const owner = new AbortController();

export async function acquireDaemonArchiveReadSession(
  slot?: number,
): Promise<ArchiveConnection> {
  getElectronDaemonHealth().setConsumerEnabled('archive_list_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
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

export function archiveReadSessionFailure(
  session: Pick<ArchiveReadClient, 'signal'>,
  error: unknown,
): unknown {
  return session.signal.aborted && !owner.signal.aborted
    ? markUnreachable(error, 'connection_lost')
    : error;
}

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

async function readInDaemon<Result>(
  workspaceId: string,
  operation: ArchiveOperation,
  read: (client: ArchiveReadClient) => Promise<Result>,
): Promise<Result> {
  if (getElectronDaemonHealth().isLatched()) throw unavailableListError();
  try {
    await (
      await import('./archived-containers')
    ).waitForArchivedContainerWrites(workspaceId);
    const { client } = await acquireDaemonArchiveReadSession();
    if (!client.manifest.has('operations', operation))
      throw unservedArchiveRead(operation);
    try {
      return await read(client);
    } catch (error) {
      throw archiveReadSessionFailure(client, error);
    }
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

export async function listArchivedContainersInDaemon(
  workspaceId: string,
  inProcess: () => Promise<ArchiveContainerListResult>,
): Promise<ArchiveContainerListResult> {
  if (!selectDaemonArchiveListRead()) return inProcess();
  return readInDaemon(workspaceId, 'core.archive.container.list', (client) =>
    client.query('core.archive.container.list', { workspaceId }),
  );
}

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

export async function readArchivedChatInDaemon(
  params: ArchiveChatGetParams,
  inProcess: () => Promise<ArchiveChatGetResult>,
): Promise<ArchiveChatGetResult> {
  if (!selectDaemonArchiveListRead()) return inProcess();
  const { workspaceId, archiveId, chatId, limit } = params;
  if (!(await archiveChatsAreNative(workspaceId, archiveId)))
    return inProcess();
  return readInDaemon(workspaceId, 'core.archive.chat.get', (client) =>
    client.query('core.archive.chat.get', {
      workspaceId,
      archiveId,
      chatId,
      limit,
    }),
  );
}

export function refreshArchivedPullRequestsInDaemon(
  workspaceId: string,
  archiveId: string,
  inProcess: (
    workspaceId: string,
    archiveId: string,
  ) => Promise<ArchivedContainerRefreshPullRequestsResponse>,
): Promise<ArchivedContainerRefreshPullRequestsResponse> {
  const operation = 'core.archive.container.pullRequests.refresh';
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(workspaceId))
    return inProcess(workspaceId, archiveId);
  return readInDaemon(workspaceId, operation, async (client) => {
    const { repos, fetchedAt } = await client.query(operation, {
      workspaceId,
      archiveId,
    });
    return { repos, fetchedAt };
  });
}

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
    'core.archive.container.summaries.list',
    async (client) => {
      const { containers, expiredIds } = await client.query(
        'core.archive.container.summaries.list',
        { workspaceId },
      );
      return { containers, expiredIds };
    },
  );
}

export function listArchivedContainerChangesInDaemon(
  request: ArchivedContainerListChangesRequest,
  inProcess: () => Promise<ArchivedContainerListChangesResponse>,
): Promise<ArchivedContainerListChangesResponse> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(request.projectId)) {
    return inProcess();
  }
  return readInDaemon(
    request.projectId,
    'core.archive.container.changes.list',
    async (client) => {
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
    },
  );
}

export function readArchivedContainerChangeDiffInDaemon(
  request: ArchivedContainerReadChangeDiffRequest,
  inProcess: () => Promise<ArchivedContainerReadChangeDiffResponse>,
): Promise<ArchivedContainerReadChangeDiffResponse> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(request.projectId)) {
    return inProcess();
  }
  return readInDaemon(
    request.projectId,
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
  );
}

export async function listArchivedWorkEntriesInDaemon(
  workspaceId: string,
  inProcess: () => Promise<ArchiveWorkEntryListResult>,
): Promise<ArchiveWorkEntryListResult> {
  if (!selectDaemonArchiveListRead() || !isProjectFolderId(workspaceId))
    return inProcess();
  try {
    return await readInDaemon(
      workspaceId,
      'core.archive.workEntry.list',
      (client) => client.query('core.archive.workEntry.list', { workspaceId }),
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
    return await readInDaemon(workspaceId, operation, read);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.archive.chat.unportable'
    )
      return null;
    throw error;
  }
}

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
