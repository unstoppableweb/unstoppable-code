import { isAbsolute } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import {
  ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE,
  ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE,
  IPC_CHANNELS,
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
  getProviderForModel,
  type ArchivedChatSummary,
  type ArchivedContainerDeleteRequest,
  type ArchivedContainerDeleteResponse,
  type ArchivedContainerIdentityRequest,
  type ArchivedContainerListAttachmentsResponse,
  type ArchivedContainerListChatsResponse,
  type ArchivedContainerManifest,
  type ArchivedContainerListChangesRequest,
  type ArchivedContainerListChangesResponse,
  type ArchivedContainerListExecutionsResponse,
  type ArchivedContainerListPlansResponse,
  type ArchivedContainerReadChangeDiffRequest,
  type ArchivedContainerReadChangeDiffResponse,
  type ArchivedContainerReadChatRequest,
  type ArchivedContainerReadChatResponse,
  type ArchivedContainerReadExecutionReportRequest,
  type ArchivedContainerReadExecutionReportResponse,
  type ArchivedContainerReadExecutionRequest,
  type ArchivedContainerReadExecutionResponse,
  type ArchivedContainerReadExecutionStepLogRequest,
  type ArchivedContainerReadExecutionStepLogResponse,
  type ArchivedContainerPullRequestRepoStatus,
  type ArchivedContainerRefreshPullRequestsRequest,
  type ArchivedContainerRefreshPullRequestsResponse,
  type ArchivedContainerRestoreRequest,
  type ArchivedContainerRestoreResponse,
  type ArchivedContainerSetLockedRequest,
  type ArchivedContainerSetLockedResponse,
  type ArchivedContainersListRequest,
  type ArchivedContainersListResponse,
  type ChangedFileInfo,
  type ChangedFileStatus,
} from '@canopy/desktop-shared/types';
import { validatePipelineRuntimeIdentifier } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  listArchivedContainers,
  purgeArchivedContainer,
  readArchivedContainerChatArchives,
  readArchivedContainerChats,
  readArchivedContainerManifest,
  setArchivedContainerLocked,
  withArchivedWorkspaceOperationLock,
} from '../lib/archived-containers';
import {
  listArchivedContainerChangesInDaemon,
  listArchivedContainerSummariesInDaemon,
  readArchivedContainerChangeDiffInDaemon,
  readArchivedContainerChatInDaemon,
  refreshArchivedPullRequestsInDaemon,
} from '../lib/daemon-archive-list-route';
import { readRetainedEntryCost } from '../cost-index/lifecycle';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { restoreArchivedContainer } from '../lib/archived-container-restore';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  projectArchiveContainerUpdate,
  projectedWorkspaceLifecycleCommands,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import type { DesktopIpcCallerResolver } from './file-tree';
import { RESTORE_WINDOW_MS, toArchivedChatSummary } from '../lib/chat-archives';
import { archivedTabForDisplay } from '../canopy-runtime/daemon-chat-archive-route';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import {
  listArchivedAttachmentsOnDaemon,
  listArchivedExecutionsOnDaemon,
  listArchivedPlansOnDaemon,
  readArchivedExecutionOnDaemon,
  readArchivedExecutionReportOnDaemon,
  readArchivedExecutionStepLogOnDaemon,
} from '../lib/daemon-archive-execution-reads';
import { retryDeferredTemporaryWorkspaceDeletion } from '../lib/worktree-service';
import { validateId } from '../lib/validation';
import {
  assertArchivedGitStateMatchesWorkspace,
  getArchivedContainerChangesService,
} from '../lib/archived-container-git';
import { fetchPrStatusForRepo } from '../lib/github-pr';
import { registerIpcHandler } from './register';
import { isE2eBuild } from '../lib/e2e-gate';
import {
  LEDGER_ARCHIVE_NOT_SAVED_MESSAGE,
  notifyLedgerOfArchivedContainerDeletion,
  readArchivedIdentity,
  recordLedgerMappingBeforeDeletion,
} from '../lib/archived-container-ledger';

type UnknownRecord = Record<string, unknown>;

async function delayArchivedChatListForE2e(containerId: string): Promise<void> {
  if (
    !isE2eBuild() ||
    process.env.CANOPY_E2E_ARCHIVED_CHAT_LIST_DELAY_CONTAINER_ID !== containerId
  ) {
    return;
  }
  const delayMs = Number.parseInt(
    process.env.CANOPY_E2E_ARCHIVED_CHAT_LIST_DELAY_MS ?? '',
    10,
  );
  if (!Number.isInteger(delayMs) || delayMs <= 0 || delayMs > 10_000) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateIdentity(request: ArchivedContainerIdentityRequest): void {
  if (
    !isRecord(request) ||
    typeof request.projectId !== 'string' ||
    typeof request.containerId !== 'string'
  ) {
    throw new Error('Invalid archived container identity');
  }
  validateId(request.projectId, 'projectId');
  validateId(request.containerId, 'containerId');
}

function validateArchivedRepoId(repoId: unknown): asserts repoId is string {
  if (typeof repoId !== 'string' || repoId.length === 0) {
    throw new Error('repoId is required');
  }
  if (
    repoId !== WORKSPACE_ROOT_REPO_ID &&
    repoId !== SINGLE_REPO_USAGE_REPO_ID
  ) {
    validateId(repoId, 'repoId');
  }
}

function validateArchivedFilePath(
  filePath: unknown,
): asserts filePath is string {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('filePath is required');
  }
  const segments = filePath.split(/[\\/]+/);
  const hasTraversal = segments.some(
    (segment) => segment === '..' || segment === '.',
  );
  const hasWindowsAbsolutePrefix =
    /^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\');
  if (
    hasTraversal ||
    isAbsolute(filePath) ||
    hasWindowsAbsolutePrefix ||
    filePath.includes('\0')
  ) {
    throw new Error('Invalid filePath');
  }
}

function validateStepCounter(value: unknown, name: string): void {
  if (
    value !== undefined &&
    (typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 10_000)
  ) {
    throw new Error(`Invalid ${name}`);
  }
}

function validateListChangesRequest(
  request: ArchivedContainerListChangesRequest,
): void {
  validateIdentity(request);
  if (
    request.cursor !== undefined &&
    (typeof request.cursor !== 'string' || request.cursor.trim().length === 0)
  ) {
    throw new Error('Invalid archived changes cursor');
  }
  if (
    request.limit !== undefined &&
    (typeof request.limit !== 'number' ||
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE)
  ) {
    throw new Error(
      `Archived changes limit must be an integer from 1 to ${ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE}`,
    );
  }
}

const CHANGED_FILE_STATUSES: readonly ChangedFileStatus[] = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'unmerged',
  'type-changed',
  'untracked',
  'unknown',
];

function isChangedFileStatus(value: unknown): value is ChangedFileStatus {
  return CHANGED_FILE_STATUSES.some((status) => status === value);
}

function sanitizeChangedFile(value: unknown): ChangedFileInfo {
  if (!isRecord(value)) throw new Error('Invalid archived changed file');
  validateArchivedFilePath(value.path);
  const insertions = value.insertions;
  const deletions = value.deletions;
  if (
    !isChangedFileStatus(value.status) ||
    typeof insertions !== 'number' ||
    !Number.isInteger(insertions) ||
    insertions < 0 ||
    typeof deletions !== 'number' ||
    !Number.isInteger(deletions) ||
    deletions < 0
  ) {
    throw new Error('Invalid archived changed file');
  }
  if (value.previousPath !== undefined) {
    validateArchivedFilePath(value.previousPath);
  }
  if (value.repoId !== undefined) {
    try {
      validateArchivedRepoId(value.repoId);
    } catch {
      throw new Error('Invalid archived changed file repoId');
    }
  }
  if (
    value.repoName !== undefined &&
    (typeof value.repoName !== 'string' ||
      value.repoName.length === 0 ||
      isAbsolute(value.repoName) ||
      /^[a-zA-Z]:[\\/]/.test(value.repoName) ||
      value.repoName.startsWith('\\\\') ||
      value.repoName.includes('\0'))
  ) {
    throw new Error('Invalid archived changed file repoName');
  }
  return {
    path: value.path,
    status: value.status,
    insertions,
    deletions,
    ...(value.previousPath !== undefined
      ? { previousPath: value.previousPath }
      : {}),
    ...(value.repoId !== undefined ? { repoId: value.repoId } : {}),
    ...(value.repoName !== undefined ? { repoName: value.repoName } : {}),
  };
}

function sanitizeListChangesResponse(
  value: unknown,
  pageSize: number,
): ArchivedContainerListChangesResponse {
  if (!isRecord(value)) {
    throw new Error('Invalid archived changes response');
  }
  const totalCount = value.totalCount;
  const nextCursor = value.nextCursor;
  if (
    !Array.isArray(value.files) ||
    value.files.length > pageSize ||
    typeof totalCount !== 'number' ||
    !Number.isInteger(totalCount) ||
    totalCount < value.files.length ||
    (nextCursor !== null &&
      (typeof nextCursor !== 'string' || nextCursor.trim().length === 0)) ||
    typeof value.truncated !== 'boolean'
  ) {
    throw new Error('Invalid archived changes response');
  }
  return {
    files: value.files.map(sanitizeChangedFile),
    totalCount,
    nextCursor,
    truncated: value.truncated,
  };
}

function sanitizeReadChangeDiffResponse(
  value: unknown,
  requestedFilePath: string,
): ArchivedContainerReadChangeDiffResponse {
  if (
    !isRecord(value) ||
    typeof value.oldValue !== 'string' ||
    typeof value.newValue !== 'string' ||
    value.filePath !== requestedFilePath ||
    value.source !== 'combined' ||
    typeof value.truncated !== 'boolean' ||
    typeof value.binary !== 'boolean'
  ) {
    throw new Error('Invalid archived change diff response');
  }
  let imagePreview: ArchivedContainerReadChangeDiffResponse['imagePreview'];
  if (value.imagePreview !== undefined) {
    if (
      !isRecord(value.imagePreview) ||
      (value.imagePreview.oldDataUrl !== undefined &&
        typeof value.imagePreview.oldDataUrl !== 'string') ||
      (value.imagePreview.newDataUrl !== undefined &&
        typeof value.imagePreview.newDataUrl !== 'string')
    ) {
      throw new Error('Invalid archived change diff image preview');
    }
    imagePreview = {
      ...(value.imagePreview.oldDataUrl !== undefined
        ? { oldDataUrl: value.imagePreview.oldDataUrl }
        : {}),
      ...(value.imagePreview.newDataUrl !== undefined
        ? { newDataUrl: value.imagePreview.newDataUrl }
        : {}),
    };
  }
  return {
    oldValue: value.oldValue,
    newValue: value.newValue,
    filePath: requestedFilePath,
    source: 'combined',
    truncated: value.truncated,
    binary: value.binary,
    ...(imagePreview !== undefined ? { imagePreview } : {}),
  };
}

export interface ArchivedContainerChangesService {
  listChanges(
    request: ArchivedContainerListChangesRequest,
  ): Promise<ArchivedContainerListChangesResponse>;
  readChangeDiff(
    request: ArchivedContainerReadChangeDiffRequest,
  ): Promise<ArchivedContainerReadChangeDiffResponse>;
}

function turnCountForTab(tab: {
  messages: Array<{ role: string }>;
  transcript?: { userMessageCount?: number };
}): number {
  return (
    tab.transcript?.userMessageCount ??
    tab.messages.filter((message) => message.role === 'user').length
  );
}

/**
 * In-flight refreshes keyed `${route}:${projectId}:${containerId}` (route is a
 * window or a Remote Control bridge). The renderer owns the TTL; this only
 * collapses one route's concurrent callers (windows, a popout, a re-select
 * landing mid-flight) onto one read instead of duplicate requests.
 */
const inFlightPullRequestRefreshes = new Map<
  string,
  Promise<ArchivedContainerRefreshPullRequestsResponse>
>();

async function refreshArchivedPullRequests(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerRefreshPullRequestsResponse> {
  const manifest = await readArchivedContainerManifest(projectId, containerId);
  // Only version-2 worktree archives record the repository/branch identity a
  // live lookup needs; everything else resolves to an empty result.
  if (manifest.version !== 2) {
    return { repos: [], fetchedAt: new Date().toISOString() };
  }
  await assertArchivedGitStateMatchesWorkspace({
    workspaceId: projectId,
    containerId,
    workspaceType: manifest.workspaceType,
    gitState: manifest.gitState,
  });
  const repos: ArchivedContainerPullRequestRepoStatus[] = await Promise.all(
    manifest.gitState.repositories.map(
      async (repository): Promise<ArchivedContainerPullRequestRepoStatus> => {
        const branchName = repository.branchName;
        if (!branchName) {
          return {
            repoId: repository.repoId,
            repoName: repository.repoName,
            status: null,
          };
        }
        // A failed lookup is indistinguishable from "no PR" to the renderer,
        // which falls back to the immutable archive-time capture either way.
        const status = await fetchPrStatusForRepo(
          repository.referenceRepoPath,
          branchName,
        ).catch(() => null);
        return {
          repoId: repository.repoId,
          repoName: repository.repoName,
          status,
        };
      },
    ),
  );
  return { repos, fetchedAt: new Date().toISOString() };
}

export function registerArchivedContainerHandlers(
  runtime: {
    dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
    resolveCaller: DesktopIpcCallerResolver;
  },
  changesService?: ArchivedContainerChangesService,
): void {
  const useDefaultChangesService = changesService === undefined;
  const resolvedChangesService =
    changesService ?? getArchivedContainerChangesService();
  // CAN-9912: only a verified local window reads an archive on the daemon;
  // a Remote Control bridge or any other sender reads in process.
  const routesChatsToDaemon = (event: IpcMainInvokeEvent): boolean => {
    try {
      return isDaemonRoutableCaller(runtime.resolveCaller(event));
    } catch {
      return false;
    }
  };
  registerIpcHandler<
    [ArchivedContainersListRequest],
    ArchivedContainersListResponse
  >(IPC_CHANNELS.archivedContainersList, async (event, request) => {
    validateId(request.projectId, 'projectId');
    const routed = !routesChatsToDaemon(event)
      ? null
      : await listArchivedContainerSummariesInDaemon(request.projectId);
    if (routed) {
      if (routed.expiredIds.length > 0) {
        const {
          hasExpiredPurgeToAttempt,
          purgeExpiredArchivedContainersForWorkspace,
        } = await import('../lib/archived-container-retention');
        if (hasExpiredPurgeToAttempt(request.projectId, routed.expiredIds)) {
          await purgeExpiredArchivedContainersForWorkspace(
            request.projectId,
            Date.now(),
            { skipRecentFailures: true },
          );
        }
      }
      const needsMeasurement = routed.containers.some(
        (container) =>
          container.diskUsage === undefined ||
          (container.version === 2 &&
            container.diskUsage.gitBytesComplete !== true),
      );
      if (needsMeasurement) {
        const { scheduleArchivedContainerDiskUsage } =
          await import('../lib/archived-container-disk-usage');
        for (const container of routed.containers) {
          if (container.diskUsage === undefined) {
            scheduleArchivedContainerDiskUsage(request.projectId, container.id);
          } else if (
            container.version === 2 &&
            container.diskUsage.gitBytesComplete !== true
          ) {
            scheduleArchivedContainerDiskUsage(
              request.projectId,
              container.id,
              { retryIncomplete: true },
            );
          }
        }
      }
      return Promise.all(
        routed.containers.map(async (container) => {
          const read = await readRetainedEntryCost(
            container.projectId,
            container.id,
            container.createdAt,
          );
          return read?.observedCostUsd === null || read === null
            ? container
            : { ...container, observedCostUsd: read.observedCostUsd };
        }),
      );
    }
    return listArchivedContainers(request.projectId);
  });

  registerIpcHandler<
    [ArchivedContainerListChangesRequest],
    ArchivedContainerListChangesResponse
  >(IPC_CHANNELS.archivedContainersListChanges, async (event, request) => {
    validateListChangesRequest(request);
    const safeRequest: ArchivedContainerListChangesRequest = {
      projectId: request.projectId,
      containerId: request.containerId,
      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
    };
    const response =
      useDefaultChangesService && routesChatsToDaemon(event)
        ? await listArchivedContainerChangesInDaemon(safeRequest, () =>
            resolvedChangesService.listChanges(safeRequest),
          )
        : await resolvedChangesService.listChanges(safeRequest);
    return sanitizeListChangesResponse(
      response,
      safeRequest.limit ?? ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE,
    );
  });

  registerIpcHandler<
    [ArchivedContainerReadChangeDiffRequest],
    ArchivedContainerReadChangeDiffResponse
  >(IPC_CHANNELS.archivedContainersReadChangeDiff, async (event, request) => {
    validateIdentity(request);
    validateArchivedRepoId(request.repoId);
    validateArchivedFilePath(request.filePath);
    const safeRequest: ArchivedContainerReadChangeDiffRequest = {
      projectId: request.projectId,
      containerId: request.containerId,
      repoId: request.repoId,
      filePath: request.filePath,
    };
    const response =
      useDefaultChangesService && routesChatsToDaemon(event)
        ? await readArchivedContainerChangeDiffInDaemon(safeRequest, () =>
            resolvedChangesService.readChangeDiff(safeRequest),
          )
        : await resolvedChangesService.readChangeDiff(safeRequest);
    return sanitizeReadChangeDiffResponse(response, safeRequest.filePath);
  });

  registerIpcHandler<
    [ArchivedContainerRefreshPullRequestsRequest],
    ArchivedContainerRefreshPullRequestsResponse
  >(
    IPC_CHANNELS.archivedContainersRefreshPullRequests,
    async (event, request) => {
      validateIdentity(request);
      // CAN-9912: Remote Control's tunnelled senders keep main's read.
      const bridge = isRemoteBridgeSender(event.sender);
      const { projectId, containerId } = request;
      const key = `${bridge ? 'bridge' : 'window'}:${projectId}:${containerId}`;
      const existing = inFlightPullRequestRefreshes.get(key);
      if (existing !== undefined) {
        return existing;
      }
      const pending = (
        bridge
          ? refreshArchivedPullRequests(projectId, containerId)
          : refreshArchivedPullRequestsInDaemon(
              projectId,
              containerId,
              refreshArchivedPullRequests,
            )
      ).finally(() => {
        inFlightPullRequestRefreshes.delete(key);
      });
      inFlightPullRequestRefreshes.set(key, pending);
      return pending;
    },
  );

  registerIpcHandler<
    [ArchivedContainerIdentityRequest],
    ArchivedContainerListChatsResponse
  >(IPC_CHANNELS.archivedContainersListChats, async (event, request) => {
    validateIdentity(request);
    await delayArchivedChatListForE2e(request.containerId);
    // CAN-9912: a window's list of a native v2 archive is the daemon's.
    const routed = !routesChatsToDaemon(event)
      ? null
      : await readArchivedContainerChatInDaemon(
          request.projectId,
          request.containerId,
          'core.archive.chat.summaries.list',
          (client) =>
            client.query('core.archive.chat.summaries.list', {
              workspaceId: request.projectId,
              archiveId: request.containerId,
            }),
        );
    if (routed) {
      const at = Date.now();
      return {
        chats: routed.chats.map(
          ({ lastActivityAt, ...entry }): ArchivedChatSummary => {
            const providerType =
              entry.providerType ??
              (entry.model ? getProviderForModel(entry.model) : undefined);
            return {
              ...entry,
              ...(providerType ? { providerType } : {}),
              restorable:
                lastActivityAt > 0 && at - lastActivityAt <= RESTORE_WINDOW_MS,
            };
          },
        ),
      };
    }
    const [manifest, chats, archives] = await Promise.all([
      readArchivedContainerManifest(request.projectId, request.containerId),
      readArchivedContainerChats(request.projectId, request.containerId),
      readArchivedContainerChatArchives(request.projectId, request.containerId),
    ]);
    const now = Date.now();
    const summaries = new Map<string, ArchivedChatSummary>(
      archives.archived.map((entry) => [
        entry.tab.id,
        { ...toArchivedChatSummary(entry, now), archived: true as const },
      ]),
    );
    for (const tab of chats.tabs) {
      if ((tab.kind ?? 'chat') !== 'chat') continue;
      summaries.set(
        tab.id,
        toArchivedChatSummary(
          {
            tab,
            archivedAt: manifest.archivedAt,
            turnCount: turnCountForTab(tab),
            ...(tab.unread ? { unread: true } : {}),
          },
          now,
        ),
      );
    }
    return {
      chats: Array.from(summaries.values()).sort((left, right) =>
        right.archivedAt.localeCompare(left.archivedAt),
      ),
    };
  });

  registerIpcHandler<
    [ArchivedContainerReadChatRequest],
    ArchivedContainerReadChatResponse
  >(IPC_CHANNELS.archivedContainersReadChat, async (event, request) => {
    validateIdentity(request);
    validateId(request.chatId, 'chatId');
    // CAN-9912: a window's read of a native v2 archive is the daemon's, with
    // image and file mention paths left on its host (empty stand-ins, as
    // chat:read-archive shows them).
    const routed = !routesChatsToDaemon(event)
      ? null
      : await readArchivedContainerChatInDaemon(
          request.projectId,
          request.containerId,
          'core.archive.chat.tab.get',
          (client) =>
            client.query('core.archive.chat.tab.get', {
              workspaceId: request.projectId,
              archiveId: request.containerId,
              chatId: request.chatId,
            }),
        );
    const displayed = routed && archivedTabForDisplay(routed.tab);
    if (displayed) return { tab: displayed };
    const [chats, archives] = await Promise.all([
      readArchivedContainerChats(request.projectId, request.containerId, {
        chatIds: [request.chatId],
        pageOnly: true,
      }),
      readArchivedContainerChatArchives(
        request.projectId,
        request.containerId,
        { chatIds: [request.chatId], pageOnly: true },
      ),
    ]);
    const tab =
      chats.tabs.find((candidate) => candidate.id === request.chatId) ??
      archives.archived.find((entry) => entry.tab.id === request.chatId)?.tab;
    if (!tab) throw new Error(`Archived chat ${request.chatId} was not found`);
    return { tab };
  });

  registerIpcHandler<
    [ArchivedContainerIdentityRequest],
    ArchivedContainerListExecutionsResponse
  >(IPC_CHANNELS.archivedContainersListExecutions, async (event, request) => {
    validateIdentity(request);
    return listArchivedExecutionsOnDaemon(event.sender, {
      projectId: request.projectId,
      containerId: request.containerId,
    });
  });

  registerIpcHandler<
    [ArchivedContainerIdentityRequest],
    ArchivedContainerListAttachmentsResponse
  >(IPC_CHANNELS.archivedContainersListAttachments, async (event, request) => {
    validateIdentity(request);
    return listArchivedAttachmentsOnDaemon(event.sender, {
      projectId: request.projectId,
      containerId: request.containerId,
    });
  });

  registerIpcHandler<
    [ArchivedContainerIdentityRequest],
    ArchivedContainerListPlansResponse
  >(IPC_CHANNELS.archivedContainersListPlans, async (event, request) => {
    validateIdentity(request);
    return listArchivedPlansOnDaemon(event.sender, {
      projectId: request.projectId,
      containerId: request.containerId,
    });
  });

  registerIpcHandler<
    [ArchivedContainerReadExecutionRequest],
    ArchivedContainerReadExecutionResponse
  >(IPC_CHANNELS.archivedContainersReadExecution, async (event, request) => {
    validateIdentity(request);
    validateId(request.executionId, 'executionId');
    return readArchivedExecutionOnDaemon(event.sender, {
      projectId: request.projectId,
      containerId: request.containerId,
      executionId: request.executionId,
    });
  });

  registerIpcHandler<
    [ArchivedContainerReadExecutionReportRequest],
    ArchivedContainerReadExecutionReportResponse
  >(
    IPC_CHANNELS.archivedContainersReadExecutionReport,
    async (event, request) => {
      validateIdentity(request);
      validateId(request.executionId, 'executionId');
      if (request.kind !== 'text' && request.kind !== 'json') {
        throw new Error('Invalid report kind');
      }
      return readArchivedExecutionReportOnDaemon(event.sender, {
        projectId: request.projectId,
        containerId: request.containerId,
        executionId: request.executionId,
        kind: request.kind,
      });
    },
  );

  registerIpcHandler<
    [ArchivedContainerReadExecutionStepLogRequest],
    ArchivedContainerReadExecutionStepLogResponse
  >(
    IPC_CHANNELS.archivedContainersReadExecutionStepLog,
    async (event, request) => {
      validateIdentity(request);
      validateId(request.executionId, 'executionId');
      // Persisted pipeline-authored ids use the documented IPC exception:
      // legacy executions may contain hyphens and matrix ids start with underscores.
      validatePipelineRuntimeIdentifier(request.jobId, 'jobId');
      validatePipelineRuntimeIdentifier(request.stepId, 'stepId');
      const legacyMatrixChildId =
        'matrix_child_id' in request ? request.matrix_child_id : undefined;
      if (legacyMatrixChildId !== undefined) {
        if (typeof legacyMatrixChildId !== 'string') {
          throw new Error('Invalid matrix_child_id');
        }
        validateId(legacyMatrixChildId, 'matrix_child_id');
      }
      validateStepCounter(request.attempt, 'attempt');
      validateStepCounter(request.iteration, 'iteration');
      validateStepCounter(request.recovery, 'recovery');
      if (
        request.logFilePath !== undefined &&
        (typeof request.logFilePath !== 'string' ||
          request.logFilePath.length > 4096)
      ) {
        throw new Error('Invalid logFilePath');
      }
      return readArchivedExecutionStepLogOnDaemon(event.sender, {
        projectId: request.projectId,
        containerId: request.containerId,
        executionId: request.executionId,
        jobId: request.jobId,
        stepId: request.stepId,
        ...(request.attempt !== undefined ? { attempt: request.attempt } : {}),
        ...(request.iteration !== undefined
          ? { iteration: request.iteration }
          : {}),
        ...(request.recovery !== undefined
          ? { recovery: request.recovery }
          : {}),
        ...(request.logFilePath ? { logFilePath: request.logFilePath } : {}),
      });
    },
  );

  registerIpcHandler<
    [ArchivedContainerRestoreRequest],
    ArchivedContainerRestoreResponse
  >(IPC_CHANNELS.archivedContainersRestore, async (event, request) => {
    validateIdentity(request);
    // Projected as core.archive.container.restore (W7b-2a).
    return projectedWorkspaceLifecycleCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    }).restoreArchive(
      { workspaceId: request.projectId, containerId: request.containerId },
      () => restoreArchivedContainer(request.projectId, request.containerId),
    );
  });

  registerIpcHandler<
    [ArchivedContainerSetLockedRequest],
    ArchivedContainerSetLockedResponse
  >(IPC_CHANNELS.archivedContainersSetLocked, async (event, request) => {
    validateIdentity(request);
    if (typeof request.locked !== 'boolean') {
      throw new Error('locked must be a boolean');
    }
    return projectArchiveContainerUpdate(
      { dispatcher: runtime.dispatcher, caller: runtime.resolveCaller(event) },
      {
        workspaceId: request.projectId,
        containerId: request.containerId,
        locked: request.locked,
      },
      () =>
        setArchivedContainerLocked(
          request.projectId,
          request.containerId,
          request.locked,
        ),
    );
  });

  registerIpcHandler<
    [ArchivedContainerDeleteRequest],
    ArchivedContainerDeleteResponse
  >(IPC_CHANNELS.archivedContainersDelete, async (_event, request) => {
    validateIdentity(request);
    if (
      request.onlyIfDeleted !== undefined &&
      typeof request.onlyIfDeleted !== 'boolean'
    ) {
      throw new Error('onlyIfDeleted must be a boolean');
    }
    const { deleted, manifest } = await withArchivedWorkspaceOperationLock(
      request.projectId,
      async (): Promise<{
        deleted: boolean;
        manifest: ArchivedContainerManifest | null;
      }> => {
        // Read the identity under the lock the purge takes, so a restore
        // cannot record a destination between this read and the purge.
        const identity = await readArchivedIdentity(
          request.projectId,
          request.containerId,
        );
        if (identity && !(await recordLedgerMappingBeforeDeletion(identity))) {
          throw new Error(LEDGER_ARCHIVE_NOT_SAVED_MESSAGE);
        }
        return {
          deleted: await purgeArchivedContainer(
            request.projectId,
            request.containerId,
            {
              operation: 'core.archive.container.delete',
              onlyIfDeleted: request.onlyIfDeleted,
            },
          ),
          manifest: identity,
        };
      },
    );
    if (deleted) {
      if (manifest) notifyLedgerOfArchivedContainerDeletion(manifest);
      await retryDeferredTemporaryWorkspaceDeletion(request.projectId).catch(
        () => null,
      );
    }
    return { deleted };
  });
}
