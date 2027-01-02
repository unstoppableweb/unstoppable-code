import type { ArchiveChatCapture } from '../canopy-runtime/daemon-chat-scope-route';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  waitForActiveArchiveCaptureWriters,
  withArchiveCaptureReservation,
} from './chat-delta-journal/writer-lock';
import {
  captureArchivedWorkspaceRootPayload,
  moveWorkspaceRootBack,
  restoreArchivedWorkspaceRootPayload,
  type ArchivedWorkspaceRepositoryRelocation,
} from './archived-workspace-root-payload';
import {
  CHAT_MIGRATION_SCRATCH_PREFIX,
  migrateLegacyChatScope,
} from '../services/chat-state-v2-repository';
import {
  ChatStateV2Backend,
  type ChatReadSelection,
} from '../services/chat-state-v2-backend';
import { AsyncLocalStorage } from 'node:async_hooks';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { archiveStorageRevision } from '@canopy/core-runtime/node/archive/storage-revision';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createReadStream, type Dirent } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  IPC_CHANNELS,
  type ArchivedChatsFile,
  type ArchivedContainerManifest,
  type ArchivedContainerSummary,
  type ArchivedGitState,
  type ArchivedProjectMcpServer,
  type ChatTabsFile,
  type TrackedPlansFile,
} from '@canopy/desktop-shared/types';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { ArchivedContainerExpiredError } from './archived-container-expired-error';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import {
  isArchivedContainerManifest,
  listArchivedContainerManifestsIn,
  readArchivedContainerManifestFile,
  safeReadDir,
} from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import {
  archivedContainerSummaryWithCost,
  captureEntryCostArchive,
  prepareEntryCostArchive,
  finishEntryCostArchive,
} from '../cost-index/lifecycle';
import { KeyedAsyncLock } from './keyed-async-lock';
import { assertNoW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';
import {
  ContainedPathRefusedError,
  isPathInside,
  readContainedFile,
  resolveContainedRealPath,
} from './path-safety';
import { errorKindForLog } from './error-properties';
import { logMainProcessWarn } from './main-process-logging';
import { truncateToUtf8Bytes } from './standalone-workspace-files';
import {
  getArchivedContainerAttachmentsDir,
  getArchivedContainerChatArchivesPath,
  getArchivedContainerChatsPath,
  getArchivedContainerDir,
  getArchivedContainerExecutionsDir,
  getArchivedContainerGitStateStagedPath,
  getArchivedContainerManifestPath,
  getArchivedContainerSummaryPath,
  getArchivedContainerTrackedPlansPath,
  getArchivedContainerWorkspaceRootDir,
  getArchivedContainersRootDir,
  getWorktreeAttachmentsDir,
  getWorktreeSummaryFilePath,
  getWorkspaceWorktreeDir,
  getDataDir,
  isAppManagedChatWorkspace,
} from './paths';
import { isArchiveDeletionAside } from '@canopy/core-runtime/node/identifiers';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans';
import { renameWithRetry } from './atomic-file';
import { resolveWorktreeCwd } from './resolve-worktree';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { sendToAllWindows } from './window-send';
import { isTrackedPlansFile } from './plan-persistence';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import { rebaseArchivedManifestRepositoryPaths } from './archived-container-root-migration';
import {
  assertArchivedGitStatePurgeable,
  invalidateArchivedContainerChanges,
  discardIncompleteArchivedGitCapture,
  readArchivedGitStagedDescriptor,
  releaseArchivedGitState,
  repinArchivedGitState,
} from './archived-container-git';
import { statOrAbsent } from './archived-container-recovery';
import {
  prepareArchiveStorageTarget,
  publishArchiveInDaemon,
  type ArchivePublicationOperation,
  purgeArchivedContainerInDaemon,
  requireArchivePurgeDaemon,
  setArchivedContainerLockedInDaemon,
} from './daemon-archive-storage-route';
import { runArchiveIoRequest } from '../archive/desktop-archive-io-runner';
import {
  isWorkspaceWorktreeCurrent,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import { readMcpServersBefore } from './inherited-plugin-defaults-normalization';
import { readWorkEntriesFile } from './cowork-work-entries-file';
import { isWorkEntryWorkspace } from './workspace-registry';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import {
  guardBotArchiveCapturePaths,
  guardBotStorage,
} from '../bots/bot-entry-guard';

const workspaceMutationLocks = new KeyedAsyncLock();
const archivedWorkspaceOperationLocks = new KeyedAsyncLock();
interface ArchivedWorkspaceOperationLease {
  projectId: string;
  active: boolean;
}
const archivedWorkspaceOperationContext = new AsyncLocalStorage<
  readonly ArchivedWorkspaceOperationLease[]
>();
const containerOperationLocks = new KeyedAsyncLock();

export interface ArchivedContainerCaptureBase {
  projectId: string;
  containerId: string;
  directory: string;
  chats: ChatTabsFile;
  chatArchives: ArchivedChatsFile;
  chatFilePresent: boolean;
  chatArchivesFilePresent: boolean;
  projectMcpServers?: ArchivedProjectMcpServer[];
}

async function withWorkspaceMutationLock<T>(
  workspaceId: string,
  mutate: () => Promise<T>,
): Promise<T> {
  assertNoW5LockFreeStep('The archive write lock');
  return workspaceMutationLocks.run(workspaceId, mutate);
}

async function waitForWorkspaceMutation(workspaceId: string): Promise<void> {
  assertNoW5LockFreeStep('The archive write lock');
  await workspaceMutationLocks.wait(workspaceId);
}

export function waitForArchivedContainerWrites(
  projectId: string,
): Promise<void> {
  validateId(projectId, 'projectId');
  return waitForWorkspaceMutation(projectId);
}

export async function withArchivedContainerOperationLock<T>(
  projectId: string,
  containerId: string,
  operation: () => Promise<T>,
): Promise<T> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  return withArchivedWorkspaceOperationLock(projectId, () =>
    containerOperationLocks.run(`${projectId}:${containerId}`, operation),
  );
}

export function isArchivedWorkspaceOperationLockHeld(
  projectId: string,
): boolean {
  return (archivedWorkspaceOperationContext.getStore() ?? []).some(
    (lease) => lease.active && lease.projectId === projectId,
  );
}

export async function withArchivedWorkspaceOperationLock<T>(
  projectId: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  validateId(projectId, 'projectId');
  signal?.throwIfAborted();
  if (isArchivedWorkspaceOperationLockHeld(projectId)) return operation();
  assertNoW5LockFreeStep('The archive operation lock');
  const inheritedLeases = (
    archivedWorkspaceOperationContext.getStore() ?? []
  ).filter((lease) => lease.active);
  return archivedWorkspaceOperationLocks.run(
    projectId,
    async () => {
      const lease: ArchivedWorkspaceOperationLease = {
        projectId,
        active: true,
      };
      try {
        return await archivedWorkspaceOperationContext.run(
          [...inheritedLeases, lease],
          operation,
        );
      } finally {
        lease.active = false;
      }
    },
    signal,
  );
}

export async function assertArchivedContainerSourceGeneration(
  projectId: string,
  containerId: string,
  expectedCreatedAt: string,
): Promise<void> {
  const current = isWorkEntryWorkspace(projectId)
    ? (await readWorkEntriesFile(projectId)).entries.some(
        (entry) =>
          entry.id === containerId && entry.createdAt === expectedCreatedAt,
      )
    : await isWorkspaceWorktreeCurrent(
        projectId,
        containerId,
        expectedCreatedAt,
      );
  if (!current) {
    throw new Error('Archive source generation changed during capture.');
  }
}

async function resetIncompleteCapture(
  projectId: string,
  containerId: string,
  expectedCreatedAt: string,
): Promise<void> {
  const directory = getArchivedContainerDir(projectId, containerId);
  await runArchiveIoRequest({
    version: 1,
    type: 'reset-directory',
    requestId: randomUUID(),
    operationId: `archive:${projectId}:${containerId}:reset-incomplete-capture`,
    projectId,
    containerId,
    expectedCreatedAt,
    input: {
      path: directory,
      allowedRoot: getArchivedContainersRootDir(projectId),
      preserveNames: [
        basename(getArchivedContainerExecutionsDir(projectId, containerId)),
        basename(
          getArchivedContainerGitStateStagedPath(projectId, containerId),
        ),
        basename(getArchivedContainerWorkspaceRootDir(projectId, containerId)),
        'recovery-files',
        'recovery.staged.json',
        'cost',
      ],
    },
  });
}

export async function restoreArchivedContainerWorkspaceRootFiles(
  projectId: string,
  containerId: string,
  destination: string,
): Promise<ArchivedWorkspaceRepositoryRelocation[]> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  return restoreArchivedWorkspaceRootPayload({
    source: getArchivedContainerWorkspaceRootDir(projectId, containerId),
    destination,
  });
}

export async function canMoveRootFilesBack(
  manifest: ArchivedContainerManifest,
  worktreeId: string,
): Promise<boolean> {
  if (manifest.version !== 2) return false;
  const { projectId, id, gitState } = manifest;
  const paths = gitState.repositories.map((repo) => repo.relativePath);
  if (paths.includes('.')) return false;
  const source = getArchivedContainerWorkspaceRootDir(projectId, id);
  const { dev } = await lstat(resolveWorktreeCwd(projectId, worktreeId));
  return (await statOrAbsent(source))?.dev === dev;
}

export async function moveRootFilesBack(
  manifest: ArchivedContainerManifest,
  worktreeId: string,
): Promise<string[]> {
  const { rootFilesPending, projectId, id, restoredTo } = manifest;
  if (!rootFilesPending) return [];
  const source = getArchivedContainerWorkspaceRootDir(projectId, id);
  const destination = resolveWorktreeCwd(projectId, worktreeId);
  const isAllBack = await moveWorkspaceRootBack(source, destination);
  const folder = `files-from-archive-${randomUUID().slice(0, 8)}`;
  if (!isAllBack) await renameWithRetry(source, join(destination, folder));
  delete manifest.rootFilesPending;
  if (manifest.lockedAt === restoredTo?.restoredAt) delete manifest.lockedAt;
  await commitArchivedContainer(manifest);
  if (isAllBack) return [];
  return [
    `Some files beside the repositories couldn't go back to their place, because something with the same name is there or they couldn't be moved. They are in the folder "${folder}" of this worktree: move them back before you start a tool that needs them.`,
  ];
}

const APPEND_INTENT_FILENAME = '.append-intent.json';

const ArchivedContainerAppendIntentSchema = z.object({
  version: z.literal(1),
  createdAt: z.string().min(1),
  projectMcpServers: z
    .array(
      z.object({
        serverId: z.string().min(1),
        configId: z.string().min(1),
        connectionId: z.string().min(1).optional(),
      }),
    )
    .optional(),
});

function getArchivedContainerAppendIntentPath(
  projectId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(projectId, containerId),
    APPEND_INTENT_FILENAME,
  );
}

interface CommittedArchiveCounts {
  readonly chatCount: number;
  readonly archivedChatCount: number;
  readonly chatIds: readonly string[];
  readonly archiveIds: readonly string[];
}

function reconcileManifestCounts(
  manifest: ArchivedContainerManifest,
  counts: CommittedArchiveCounts,
  nextProjectMcpServers: ArchivedProjectMcpServer[] | undefined,
  beforeCounts?: CommittedArchiveCounts,
): { changed: boolean; manifest: ArchivedContainerManifest } {
  const countsChanged =
    counts.chatCount !== manifest.chatCount ||
    counts.archivedChatCount !== manifest.archivedChatCount;
  const idsChanged =
    beforeCounts !== undefined &&
    (!isDeepStrictEqual(counts.chatIds, beforeCounts.chatIds) ||
      !isDeepStrictEqual(counts.archiveIds, beforeCounts.archiveIds));
  if (!countsChanged && !idsChanged) {
    return { changed: false, manifest };
  }
  const sameMcp = isDeepStrictEqual(
    manifest.projectMcpServers,
    nextProjectMcpServers,
  );
  const { projectMcpServers: _dropped, ...base } = manifest;
  void _dropped;
  const nextManifest: ArchivedContainerManifest = {
    ...base,
    ...(sameMcp && manifest.projectMcpServers
      ? { projectMcpServers: manifest.projectMcpServers }
      : {}),
    chatCount: counts.chatCount,
    archivedChatCount: counts.archivedChatCount,
  };
  return { changed: true, manifest: nextManifest };
}

async function writeSyncedFileAtomic(
  tempPath: string,
  targetPath: string,
  content: string,
  publish?: () => Promise<void>,
): Promise<void> {
  let renamed = false;
  try {
    const handle = await open(tempPath, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (publish) {
      try {
        await publish();
      } catch (error) {
        const revoked = `${tempPath}.revoked`;
        try {
          await renameWithRetry(tempPath, revoked);
        } catch (revokeError) {
          if (
            !isErrnoException(revokeError) ||
            revokeError.code !== 'ENOENT' ||
            (await readContainedFile(dirname(targetPath), targetPath)) !==
              content
          )
            throw error;
          renamed = true;
        }
        if (!renamed) {
          await rm(revoked, { force: true }).catch(() => undefined);
          throw error;
        }
      }
    } else {
      await renameWithRetry(tempPath, targetPath);
    }
    renamed = true;
    await flushDirectory(dirname(targetPath));
  } finally {
    if (!renamed) await rm(tempPath, { force: true }).catch(() => undefined);
  }
}
async function writeAppendIntentLocked(
  projectId: string,
  containerId: string,
  createdAt: string,
  projectMcpServers: ArchivedProjectMcpServer[] | undefined,
): Promise<void> {
  const intentPath = getArchivedContainerAppendIntentPath(
    projectId,
    containerId,
  );
  await guardBotStorage(projectId, [intentPath]);
  const tempPath = join(
    dirname(intentPath),
    `.append-intent-${randomUUID()}.tmp`,
  );
  await writeSyncedFileAtomic(
    tempPath,
    intentPath,
    `${JSON.stringify({
      version: 1,
      createdAt,
      ...(projectMcpServers ? { projectMcpServers } : {}),
    })}\n`,
  );
}

async function clearAppendIntent(
  projectId: string,
  containerId: string,
): Promise<void> {
  await rm(getArchivedContainerAppendIntentPath(projectId, containerId), {
    force: true,
  }).catch(() => undefined);
}

async function writeManifestFileLocked(
  manifest: ArchivedContainerManifest,
  publication?: {
    operation: ArchivePublicationOperation;
    previousRevision: string | null;
  },
): Promise<void> {
  if (!isArchivedContainerManifest(manifest)) {
    throw new Error('Invalid archived container manifest');
  }
  const filePath = getArchivedContainerManifestPath(
    manifest.projectId,
    manifest.id,
  );
  await guardBotStorage(manifest.projectId, [filePath]);
  const containerDir = dirname(filePath);
  const containersRoot = dirname(containerDir);
  const containerExisted = await stat(containerDir).then(
    () => true,
    () => false,
  );
  const rootExisted = await stat(containersRoot).then(
    () => true,
    () => false,
  );
  const stageId = randomUUID();
  const tempPath = join(containerDir, `.container-${stageId}.tmp`);
  await mkdir(containerDir, { recursive: true });
  const content = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeSyncedFileAtomic(
    tempPath,
    filePath,
    content,
    publication
      ? async (): Promise<void> =>
          publishArchiveInDaemon({
            operation: publication.operation,
            workspaceId: manifest.projectId,
            worktreeId: manifest.originalWorktree?.uuid,
            publication: {
              archiveId: manifest.id,
              appManaged: isAppManagedChatWorkspace(manifest.projectId),
              stageId,
              createdAt: manifest.createdAt,
              revision: archiveStorageRevision(
                await lstat(containerDir),
                content,
              ),
              previousRevision: publication.previousRevision,
            },
          })
      : undefined,
  );

  if (!containerExisted) {
    await flushDirectory(containersRoot);
  }
  if (!rootExisted) {
    await flushDirectory(dirname(containersRoot));
  }
}

async function reconcileCommittedAppendLocked(options: {
  projectId: string;
  containerId: string;
  committed: ArchivedContainerManifest;
  captured: ChatStorageV2;
  projectMcpServers: ArchivedProjectMcpServer[] | undefined;
  beforeCounts: CommittedArchiveCounts;
}): Promise<void> {
  const afterCounts = await new ChatStateV2Backend(
    options.captured,
  ).committedManifestCounts();
  const reconciled = reconcileManifestCounts(
    options.committed,
    afterCounts,
    options.projectMcpServers,
    options.beforeCounts,
  );
  if (reconciled.changed) {
    await writeManifestFileLocked(reconciled.manifest);
  }
  await clearAppendIntent(options.projectId, options.containerId);
}

export async function beginArchivedContainerCapture(
  projectId: string,
  containerId: string,
  options?: {
    captureWorkspaceRootFiles?: boolean;
    managedRepoIds?: readonly string[];
    allowDuringScopeDeletion?: boolean;
    captureChats?: ArchiveChatCapture;
    expectedCreatedAt?: string;
    appendToCommittedCapture?: boolean;
    retryWorktreeFenceRelease?: true;
    sourceWorktreeId?: string;
  },
): Promise<ArchivedContainerCaptureBase> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  const sourceWorktreeId = options?.sourceWorktreeId ?? containerId;
  validateId(sourceWorktreeId, 'worktreeId');
  const directory = getArchivedContainerDir(projectId, containerId);
  await guardBotArchiveCapturePaths(projectId, [directory]);
  const expectedCreatedAt =
    options?.expectedCreatedAt ?? '1970-01-01T00:00:00.000Z';
  if (options?.expectedCreatedAt) {
    await assertArchivedContainerSourceGeneration(
      projectId,
      sourceWorktreeId,
      options.expectedCreatedAt,
    );
  }
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  let costPrepared = false;
  try {
    await getAppAdvisorWatcherService().cancelLocalScope(
      projectId,
      sourceWorktreeId,
    );
    const { getChatStateService } =
      await import('../services/chat-state-access');
    await prepareEntryCostArchive(projectId, sourceWorktreeId);
    costPrepared = true;
    const projectMcpServers = await readMcpServersBefore(projectId);
    return await withWorkspaceMutationLock(projectId, async () => {
      await waitForActiveArchiveCaptureWriters(directory, {
        cancelUnclaimed: true,
      });
      let committed: ArchivedContainerManifest | undefined;
      try {
        const rawCommitted = await readManifestFileRaw(projectId, containerId);
        const prior = await reconcileManifestWithPendingIntent(
          projectId,
          containerId,
          rawCommitted,
          { strict: true },
        );
        if (prior.hasIntent) {
          if (prior.changed) {
            await writeManifestFileLocked(prior.manifest);
          }
          await clearAppendIntent(projectId, containerId);
          committed = prior.manifest;
        } else {
          committed = rawCommitted;
        }
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      }
      if (!committed) {
        await resetIncompleteCapture(projectId, containerId, expectedCreatedAt);
      }
      const append =
        options?.appendToCommittedCapture === true &&
        committed !== undefined &&
        committed.createdAt === expectedCreatedAt &&
        committed.restoredTo === undefined;
      await mkdir(directory, { recursive: true });

      const captured = archivedChatStorage(projectId, containerId);
      if (options?.captureChats && committed && !append)
        throw new Error('The archived Work Entry has changed.');
      const captureChats = options?.captureChats;
      const key = randomUUID();
      let beforeCounts: CommittedArchiveCounts | undefined;
      if (captureChats && append && committed) {
        beforeCounts = await new ChatStateV2Backend(
          captured,
        ).committedManifestCounts();
        await writeAppendIntentLocked(
          projectId,
          containerId,
          committed.createdAt,
          projectMcpServers,
        );
      }
      let receipt: Awaited<ReturnType<ArchiveChatCapture>> | undefined;
      if (captureChats) {
        try {
          receipt = await withArchiveCaptureReservation(directory, key, () =>
            captureChats(projectId, containerId, key),
          );
        } catch (error) {
          if (append && committed && beforeCounts) {
            try {
              await reconcileCommittedAppendLocked({
                projectId,
                containerId,
                committed,
                captured,
                projectMcpServers,
                beforeCounts,
              });
            } catch {}
          }
          throw error;
        }
      }
      if (!options?.captureChats)
        await getChatStateService().captureStorageScope(
          { projectId, worktreeId: sourceWorktreeId },
          captured,
          options?.allowDuringScopeDeletion === true,
          async (source, destination) => {
            await runArchiveIoRequest({
              version: 1,
              type: 'copy-chat-storage',
              requestId: randomUUID(),
              operationId: `archive:${projectId}:${containerId}:copy-chat-storage`,
              projectId,
              containerId,
              expectedCreatedAt,
              input: {
                source: source.descriptor(),
                destination: destination.descriptor(),
              },
            });
          },
          append,
        );
      const backend = new ChatStateV2Backend(captured);
      const capturedState = receipt
        ? await backend.committedState()
        : await backend.state();
      if (
        receipt &&
        (!isDeepStrictEqual(
          receipt.capturedChatIds,
          capturedState.tabsFile.tabs.map((tab) => tab.id),
        ) ||
          !isDeepStrictEqual(
            receipt.capturedArchiveIds,
            capturedState.archivesFile.archived.map((entry) => entry.tab.id),
          ))
      )
        throw new Error('The archived chats do not match the capture receipt.');
      const addedChats =
        committed !== undefined &&
        (capturedState.tabsFile.tabs.filter(
          (tab) => (tab.kind ?? 'chat') === 'chat',
        ).length !== committed.chatCount ||
          capturedState.archivesFile.archived.length !==
            committed.archivedChatCount);
      const record =
        committed === undefined ||
        isDeepStrictEqual(committed.projectMcpServers, projectMcpServers)
          ? projectMcpServers
          : addedChats
            ? undefined
            : committed.projectMcpServers;
      if (captureChats && append && committed && beforeCounts) {
        await reconcileCommittedAppendLocked({
          projectId,
          containerId,
          committed,
          captured,
          projectMcpServers,
          beforeCounts,
        });
      }

      const summarySource = getWorktreeSummaryFilePath(
        projectId,
        sourceWorktreeId,
      );
      const trackedPlansSource = trackedPlansFileUnder(
        getDataDir(),
        projectId,
        sourceWorktreeId,
      );
      const attachmentsSource = getWorktreeAttachmentsDir(
        projectId,
        sourceWorktreeId,
      );
      await guardBotArchiveCapturePaths(projectId, [
        summarySource,
        trackedPlansSource,
        attachmentsSource,
      ]);
      const keepFiles = append && committed?.kind !== 'worktree';
      await runArchiveIoRequest({
        version: 1,
        type: 'copy-payload',
        requestId: randomUUID(),
        operationId: `archive:${projectId}:${containerId}:copy-managed-payload`,
        projectId,
        containerId,
        expectedCreatedAt,
        input: {
          sourceRoots: [summarySource, trackedPlansSource, attachmentsSource],
          destinationRoot: directory,
          entries: [
            {
              kind: 'file',
              source: summarySource,
              destination: getArchivedContainerSummaryPath(
                projectId,
                containerId,
              ),
              missingSource: 'ignore',
              keepExisting: keepFiles,
            },
            {
              kind: 'file',
              source: trackedPlansSource,
              destination: getArchivedContainerTrackedPlansPath(
                projectId,
                containerId,
              ),
              missingSource: 'ignore',
              keepExisting: append,
            },
            {
              kind: 'directory',
              source: attachmentsSource,
              destination: getArchivedContainerAttachmentsDir(
                projectId,
                containerId,
              ),
              missingSource: 'ignore',
              keepExisting: append,
            },
          ],
        },
      });
      await captureEntryCostArchive(projectId, sourceWorktreeId, containerId);

      if (options?.captureWorkspaceRootFiles) {
        await captureArchivedWorkspaceRootPayload({
          source: getWorkspaceWorktreeDir(projectId, sourceWorktreeId),
          destination: getArchivedContainerWorkspaceRootDir(
            projectId,
            containerId,
          ),
          managedRepoIds: options.managedRepoIds ?? [],
          copyExecutor: async (input) => {
            await runArchiveIoRequest({
              version: 1,
              type: 'copy-payload',
              requestId: randomUUID(),
              operationId: `archive:${projectId}:${containerId}:copy-workspace-root`,
              projectId,
              containerId,
              expectedCreatedAt,
              input,
            });
          },
          removeExecutor: async (input) => {
            await runArchiveIoRequest({
              version: 1,
              type: 'remove-directory',
              requestId: randomUUID(),
              operationId: `archive:${projectId}:${containerId}:remove-workspace-root:${basename(input.path)}`,
              projectId,
              containerId,
              expectedCreatedAt,
              input,
            });
          },
        });
      }

      if (options?.expectedCreatedAt) {
        await assertArchivedContainerSourceGeneration(
          projectId,
          sourceWorktreeId,
          options.expectedCreatedAt,
        );
      }

      return {
        projectId,
        containerId,
        directory,
        chats: capturedState.tabsFile,
        chatArchives: capturedState.archivesFile,
        chatFilePresent: true,
        chatArchivesFilePresent: true,
        ...(record ? { projectMcpServers: record } : {}),
      };
    });
  } catch (error) {
    const retry = options?.retryWorktreeFenceRelease;
    await getAppAdvisorWatcherService()
      .releaseLocalScopeFence(
        projectId,
        sourceWorktreeId,
        retry ? { retryOnFailure: true } : undefined,
      )
      .catch((releaseError: unknown) => {
        if (!retry)
          logMainProcessWarn(
            'Could not release the watcher fence or rescan after a failed initial capture.',
            errorKindForLog(releaseError),
          );
      });
    throw error;
  } finally {
    if (costPrepared) await finishEntryCostArchive(projectId, sourceWorktreeId);
  }
}

export async function countArchivedContainerExecutions(
  projectId: string,
  containerId: string,
): Promise<number> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  let entries: Dirent[];
  try {
    entries = await readdir(
      getArchivedContainerExecutionsDir(projectId, containerId),
      { withFileTypes: true },
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return 0;
    throw error;
  }
  return entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.json'),
  ).length;
}

export async function commitArchivedContainer(
  manifest: ArchivedContainerManifest,
  operation?: ArchivePublicationOperation,
): Promise<void> {
  if (!isArchivedContainerManifest(manifest)) {
    throw new Error('Invalid archived container manifest');
  }
  await withWorkspaceMutationLock(manifest.projectId, async () => {
    await waitForActiveArchiveCaptureWriters(
      getArchivedContainerDir(manifest.projectId, manifest.id),
      { cancelUnclaimed: true },
    );
    let toWrite = manifest;
    let previousRevision: string | null = null;
    try {
      const rawExisting = await readManifestFileRaw(
        manifest.projectId,
        manifest.id,
      );
      if (operation) {
        previousRevision = (await prepareArchiveStorageTarget(rawExisting))
          .expectedRevision;
      }
      if (rawExisting.createdAt === manifest.createdAt) {
        const prior = await reconcileManifestWithPendingIntent(
          manifest.projectId,
          manifest.id,
          rawExisting,
          { strict: true },
        );
        if (prior.hasIntent && prior.changed) {
          const { projectMcpServers: _staleMcp, ...callerFields } = manifest;
          void _staleMcp;
          toWrite = {
            ...callerFields,
            chatCount: prior.manifest.chatCount,
            archivedChatCount: prior.manifest.archivedChatCount,
            ...(prior.manifest.projectMcpServers !== undefined
              ? { projectMcpServers: prior.manifest.projectMcpServers }
              : {}),
          };
        }
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    await writeManifestFileLocked(
      toWrite,
      operation ? { operation, previousRevision } : undefined,
    );
    await clearAppendIntent(manifest.projectId, manifest.id);
  });
}

async function readManifestFileRaw(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerManifest> {
  const filePath = getArchivedContainerManifestPath(projectId, containerId);
  const parsed = await readArchivedContainerManifestFile(
    projectId,
    containerId,
    filePath,
  );
  return rebaseArchivedManifestRepositoryPaths(parsed);
}

async function reconcileManifestWithPendingIntent(
  projectId: string,
  containerId: string,
  rawManifest: ArchivedContainerManifest,
  options?: { readonly strict?: boolean },
): Promise<{
  readonly hasIntent: boolean;
  readonly changed: boolean;
  readonly manifest: ArchivedContainerManifest;
}> {
  let rawIntent: string;
  try {
    rawIntent = await readContainedFile(
      getArchivedContainerDir(projectId, containerId),
      getArchivedContainerAppendIntentPath(projectId, containerId),
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { hasIntent: false, changed: false, manifest: rawManifest };
    }
    if (options?.strict) throw error;
    return { hasIntent: false, changed: false, manifest: rawManifest };
  }
  try {
    const intent = ArchivedContainerAppendIntentSchema.parse(
      JSON.parse(rawIntent),
    );
    if (intent.createdAt === rawManifest.createdAt) {
      const store = archivedChatStorage(projectId, containerId);
      if ((await store.authority()) === 'v2') {
        const counts = await new ChatStateV2Backend(
          store,
        ).committedManifestCounts();
        const reconciled = reconcileManifestCounts(
          rawManifest,
          counts,
          intent.projectMcpServers,
        );
        return {
          hasIntent: true,
          changed: reconciled.changed,
          manifest: reconciled.manifest,
        };
      }
    }
    return { hasIntent: true, changed: false, manifest: rawManifest };
  } catch (error) {
    if (
      options?.strict &&
      !(error instanceof SyntaxError) &&
      !(error instanceof z.ZodError)
    ) {
      throw error;
    }
    return { hasIntent: false, changed: false, manifest: rawManifest };
  }
}

async function readManifestFile(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerManifest> {
  const rebased = await readManifestFileRaw(projectId, containerId);
  return (
    await reconcileManifestWithPendingIntent(projectId, containerId, rebased)
  ).manifest;
}

export async function readArchivedContainerManifest(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerManifest> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  await waitForWorkspaceMutation(projectId);
  const manifest = await readManifestFile(projectId, containerId);
  if (isArchivedContainerExpired(manifest, Date.now())) {
    throw new ArchivedContainerExpiredError(
      `Archived container ${containerId} was not found`,
    );
  }
  return manifest;
}

export async function readArchivedContainerManifestIncludingExpired(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerManifest> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  await waitForWorkspaceMutation(projectId);
  return readManifestFile(projectId, containerId);
}

export async function listArchivedContainerManifests(
  projectId: string,
): Promise<ArchivedContainerManifest[]> {
  validateId(projectId, 'projectId');
  await waitForWorkspaceMutation(projectId);
  return listArchivedContainerManifestsIn(
    projectId,
    getArchivedContainersRootDir,
    readManifestFile,
  );
}

export async function listArchivedContainerManifestsStrict(
  projectId: string,
  skipping: ReadonlySet<string> = new Set(),
  passMissingRecords = false,
): Promise<ArchivedContainerManifest[]> {
  validateId(projectId, 'projectId');
  await waitForWorkspaceMutation(projectId);
  const manifests: ArchivedContainerManifest[] = [];
  for (const entry of await safeReadDir(
    getArchivedContainersRootDir(projectId),
  )) {
    if (
      !entry.isDirectory() ||
      skipping.has(entry.name) ||
      isArchiveDeletionAside(entry.name)
    )
      continue;
    validateId(entry.name, 'containerId');
    const record = getArchivedContainerManifestPath(projectId, entry.name);
    if (passMissingRecords && !(await statOrAbsent(record))) continue;
    manifests.push(await readManifestFile(projectId, entry.name));
  }
  return manifests.sort((left, right) =>
    right.archivedAt.localeCompare(left.archivedAt),
  );
}

export async function listArchivedContainers(
  projectId: string,
): Promise<ArchivedContainerSummary[]> {
  const now = Date.now();
  const manifests = await listArchivedContainerManifests(projectId);
  const live = manifests.filter(
    (manifest) => !isArchivedContainerExpired(manifest, now),
  );
  if (live.length !== manifests.length) {
    const {
      hasExpiredPurgeToAttempt,
      purgeExpiredArchivedContainersForWorkspace,
    } = await import('./archived-container-retention');
    const expiredIds = manifests
      .filter((manifest) => isArchivedContainerExpired(manifest, now))
      .map((manifest) => manifest.id);
    if (hasExpiredPurgeToAttempt(projectId, expiredIds)) {
      await purgeExpiredArchivedContainersForWorkspace(projectId, now, {
        skipRecentFailures: true,
      });
    }
  }
  const needsMeasurement = live.some(
    (manifest) =>
      manifest.diskUsage === undefined ||
      (manifest.version === 2 && manifest.diskUsage.gitBytesComplete !== true),
  );
  if (needsMeasurement) {
    const { scheduleArchivedContainerDiskUsage } =
      await import('./archived-container-disk-usage');
    for (const manifest of live) {
      if (manifest.diskUsage === undefined) {
        scheduleArchivedContainerDiskUsage(projectId, manifest.id);
      } else if (
        manifest.version === 2 &&
        manifest.diskUsage.gitBytesComplete !== true
      ) {
        scheduleArchivedContainerDiskUsage(projectId, manifest.id, {
          retryIncomplete: true,
        });
      }
    }
  }
  return Promise.all(live.map(archivedContainerSummaryWithCost));
}

export async function countArchivedContainers(
  projectId: string,
  { waitForMutation = true }: { waitForMutation?: boolean } = {},
): Promise<number> {
  validateId(projectId, 'projectId');
  if (!waitForMutation) return countCommittedContainersCached(projectId);
  await waitForWorkspaceMutation(projectId);
  let count = 0;
  for (const entry of await safeReadDir(
    getArchivedContainersRootDir(projectId),
  )) {
    if (!entry.isDirectory()) continue;
    try {
      validateId(entry.name, 'containerId');
      await access(getArchivedContainerManifestPath(projectId, entry.name));
      count += 1;
    } catch {}
  }
  return count;
}

interface CommittedContainerCount {
  rootIdentity: string;
  committed: Set<string>;
}
const committedContainerCounts = new Map<string, CommittedContainerCount>();
const committedContainerCountGenerations = new Map<string, number>();

function forgetCommittedContainerCount(projectId: string): void {
  committedContainerCounts.delete(projectId);
  committedContainerCountGenerations.set(
    projectId,
    (committedContainerCountGenerations.get(projectId) ?? 0) + 1,
  );
}

async function countCommittedContainersCached(
  projectId: string,
): Promise<number> {
  const root = getArchivedContainersRootDir(projectId);
  const generation = committedContainerCountGenerations.get(projectId) ?? 0;
  let rootIdentity: string;
  try {
    const stats = await stat(root, { bigint: true });
    rootIdentity = `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
  } catch {
    committedContainerCounts.delete(projectId);
    return 0;
  }
  const previous = committedContainerCounts.get(projectId);
  const known =
    previous?.rootIdentity === rootIdentity ? previous.committed : undefined;
  const committed = new Set<string>();
  for (const entry of await safeReadDir(root)) {
    if (!entry.isDirectory()) continue;
    try {
      validateId(entry.name, 'containerId');
    } catch {
      continue;
    }
    if (known?.has(entry.name)) {
      committed.add(entry.name);
      continue;
    }
    try {
      await access(getArchivedContainerManifestPath(projectId, entry.name));
      committed.add(entry.name);
    } catch {}
  }
  if ((committedContainerCountGenerations.get(projectId) ?? 0) === generation)
    committedContainerCounts.set(projectId, { rootIdentity, committed });
  else committedContainerCounts.delete(projectId);
  return committed.size;
}

function assertContainerPath(
  projectId: string,
  containerId: string,
  targetPath: string,
): string {
  const containerDir = getArchivedContainerDir(projectId, containerId);
  const resolved = resolve(targetPath);
  if (!isPathInside(containerDir, resolved)) {
    throw new Error('Invalid archived container path');
  }
  return resolved;
}

export function resolveArchivedContainerRelativePath(
  projectId: string,
  containerId: string,
  relativePath: string,
): string {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  return assertContainerPath(
    projectId,
    containerId,
    join(getArchivedContainerDir(projectId, containerId), relativePath),
  );
}

export type ArchivedContainerFileRead = 'execution-report' | 'step-log';

function logArchivedContainerRefusal(
  operation: ArchivedContainerFileRead | 'partial-restore-cleanup',
  error: ContainedPathRefusedError,
  projectId: string,
  containerId: string,
): void {
  logMainProcessWarn(
    '[archived-containers] Refused a path inside a container',
    {
      reason: `archived-container-${error.reason}`,
      operation,
      projectId,
      containerId,
    },
  );
}

export async function readArchivedContainerFile(
  projectId: string,
  containerId: string,
  filePath: string,
  operation: ArchivedContainerFileRead,
): Promise<string> {
  try {
    return await readContainedFile(
      getArchivedContainerDir(projectId, containerId),
      filePath,
    );
  } catch (error) {
    if (error instanceof ContainedPathRefusedError) {
      logArchivedContainerRefusal(operation, error, projectId, containerId);
    }
    throw error;
  }
}

async function assertArchivedContainerDirectoryNotLinked(
  projectId: string,
  containerId: string,
): Promise<void> {
  const containerDir = getArchivedContainerDir(projectId, containerId);
  try {
    await resolveContainedRealPath(containerDir, containerDir);
  } catch (error) {
    if (error instanceof ContainedPathRefusedError) {
      logArchivedContainerRefusal(
        'partial-restore-cleanup',
        error,
        projectId,
        containerId,
      );
    }
    throw error;
  }
}

function archivedChatStorage(
  projectId: string,
  containerId: string,
): ChatStorageV2 {
  return new ChatStorageV2(
    getArchivedContainerDir(projectId, containerId),
    containerId,
    [
      getArchivedContainerChatsPath(projectId, containerId),
      getArchivedContainerChatArchivesPath(projectId, containerId),
      join(
        getArchivedContainerDir(projectId, containerId),
        'chat-journal.jsonl',
      ),
    ],
  );
}

function archivedChatWriterRows(): readonly StorageOwnershipRow[] {
  return STORAGE_OWNERSHIP.filter(
    (row) => row.id === 'archived_containers',
  ).flatMap((row) =>
    CHAT_STORAGE_WRITER_NAMESPACES.map((id) => ({ ...row, id })),
  );
}

async function removeAbandonedUpgradeScratch(
  containerDirectory: string,
): Promise<void> {
  const names = await readdir(containerDirectory);
  for (const name of names)
    if (name.startsWith(CHAT_MIGRATION_SCRATCH_PREFIX))
      await rm(join(containerDirectory, name), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
}

export async function getArchivedContainerChatStorage(
  projectId: string,
  containerId: string,
): Promise<ChatStorageV2> {
  return withArchivedWorkspaceOperationLock(projectId, async () => {
    await waitForActiveArchiveCaptureWriters(
      getArchivedContainerDir(projectId, containerId),
    );
    const manifest = await readArchivedContainerManifest(
      projectId,
      containerId,
    );
    if (manifest.restoredTo)
      throw new Error('Archived chat payloads have already been restored');
    const store = archivedChatStorage(projectId, containerId);
    await removeAbandonedUpgradeScratch(
      getArchivedContainerDir(projectId, containerId),
    );
    await migrateLegacyChatScope(
      store,
      {
        tabs: getArchivedContainerChatsPath(projectId, containerId),
        archives: getArchivedContainerChatArchivesPath(projectId, containerId),
        journal: join(
          getArchivedContainerDir(projectId, containerId),
          'chat-journal.jsonl',
        ),
      },
      {
        ownershipRows: archivedChatWriterRows(),
        scratchParent: getArchivedContainerDir(projectId, containerId),
      },
    );
    return store;
  });
}

export async function archivedContainerHoldsChatReadOnly(
  projectId: string,
  containerId: string,
  chatId: string,
): Promise<boolean> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  const store = archivedChatStorage(projectId, containerId);
  if ((await store.authority()) !== 'v2') return false;
  const counts = await new ChatStateV2Backend(store).committedManifestCounts();
  return counts.chatIds.includes(chatId) || counts.archiveIds.includes(chatId);
}

export async function archivedContainerChatsAreNative(
  projectId: string,
  containerId: string,
): Promise<boolean> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  return (
    (await archivedChatStorage(projectId, containerId).authority()) === 'v2'
  );
}

export async function readArchivedContainerChats(
  projectId: string,
  containerId: string,
  selection: ChatReadSelection = {},
): Promise<ChatTabsFile> {
  const store = await getArchivedContainerChatStorage(projectId, containerId);
  return (await new ChatStateV2Backend(store).committedState(selection))
    .tabsFile;
}

export async function readArchivedContainerChatArchives(
  projectId: string,
  containerId: string,
  selection: ChatReadSelection = {},
): Promise<ArchivedChatsFile> {
  const store = await getArchivedContainerChatStorage(projectId, containerId);
  return (await new ChatStateV2Backend(store).committedState(selection))
    .archivesFile;
}

export async function readArchivedContainerTrackedPlans(
  projectId: string,
  containerId: string,
): Promise<TrackedPlansFile | null> {
  await readArchivedContainerManifest(projectId, containerId);
  return readCapturedTrackedPlansFile(projectId, containerId);
}

async function readCapturedTrackedPlansFile(
  projectId: string,
  containerId: string,
): Promise<TrackedPlansFile | null> {
  const filePath = getArchivedContainerTrackedPlansPath(projectId, containerId);
  let contents: string;
  try {
    contents = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { version: 1, plans: [] };
    }
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(contents);
    if (isTrackedPlansFile(parsed)) return parsed;
  } catch {}
  return null;
}

async function sourceHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}
const NOT_ADDED =
  "Couldn't add the newest attachments and plans to this worktree's archive, so they were kept here. Try again.";
const missingAsUndefined = (error: unknown): undefined => {
  if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
};
async function addBeside(
  to: string,
  root: string,
  from: Buffer | string,
  hash?: string,
): Promise<void> {
  const beside = join(root, `.${randomUUID()}.adding`);
  await mkdir(dirname(to), { recursive: true });
  if (typeof from === 'string') await copyFile(from, beside);
  else await writeFile(beside, from);
  if (hash && hash !== (await sourceHash(beside))) throw new Error('Changed');
  await chmod(beside, 0o600);
  const handle = await open(beside, 'r+');
  await handle.sync().finally(() => handle.close());
  await rename(beside, to);
}
async function firstFree(
  names: (n: number) => string,
  same: (name: string) => Promise<boolean | undefined> | boolean | undefined,
): Promise<string | undefined> {
  for (let n = 0; ; n += 1) {
    const found = await same(names(n));
    if (found === undefined) return names(n);
    if (found) return undefined;
  }
}
function plansOf(bytes: Buffer): TrackedPlansFile | undefined {
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (isTrackedPlansFile(parsed)) return parsed;
  } catch {}
  return undefined;
}
export async function addMissingToArchive(
  project: string,
  worktree: string,
  container = worktree,
): Promise<void> {
  const from = getWorktreeAttachmentsDir(project, worktree);
  const into = getArchivedContainerAttachmentsDir(project, container);
  const root = dirname(into);
  const plansPath = getArchivedContainerTrackedPlansPath(project, container);
  const sourcePlans = trackedPlansFileUnder(getDataDir(), project, worktree);
  const seen = (plan: object): object => ({ ...plan, share: 0, updatedAt: 0 });
  const code = (bytes: Buffer): string =>
    createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const { hasConfirmedWorktreeDataHold } =
    await import('./worktree-data-purge-queue');
  if (!hasConfirmedWorktreeDataHold(project, worktree))
    throw new WorktreeArchiveRefusedError('payload-not-saved', NOT_ADDED);
  await withWorkspaceMutationLock(project, async () => {
    try {
      const present = await lstat(from).catch(missingAsUndefined);
      const listed = present
        ? await readdir(from, { recursive: true, withFileTypes: true })
        : [];
      for (const entry of listed) {
        if (entry.isDirectory()) continue;
        const file = join(entry.parentPath, entry.name);
        const at = join(into, relative(from, file));
        if (!entry.isFile()) {
          const link = await readlink(file);
          if ((await readlink(at).catch(missingAsUndefined)) === link) continue;
          throw new Error(`${entry.name} is no file`);
        }
        const size = (await stat(file)).size;
        const hash = await sourceHash(file);
        const same = async (path: string): Promise<boolean | undefined> =>
          (await lstat(path).catch(missingAsUndefined))?.isFile() &&
          (await stat(path)).size === size &&
          (await sourceHash(path)) === hash;
        const ext = extname(at);
        const named = (n: number): string => {
          const tag = `-${hash.slice(0, 8)}${n > 1 ? `-${n}` : ''}${ext}`;
          const stem = truncateToUtf8Bytes(
            basename(at, ext),
            255 - Buffer.byteLength(tag),
          );
          return n ? join(dirname(at), `${stem}${tag}`) : at;
        };
        const to = await firstFree(named, same);
        if (to !== undefined) await addBeside(to, root, file, hash);
      }
      const fresh = await readFile(sourcePlans).catch(missingAsUndefined);
      const known = await readFile(plansPath).catch(missingAsUndefined);
      if (!fresh || known?.equals(fresh)) return;
      const kept = known ? plansOf(known) : undefined;
      if (known && !(kept && plansOf(fresh))) {
        const to = await firstFree(
          (n) => join(into, `later-plans-${n + 1}.json`),
          async (path) =>
            (await lstat(path).catch(missingAsUndefined))?.isFile() &&
            (await stat(path)).size === fresh.length &&
            (await readFile(path)).equals(fresh),
        );
        if (to !== undefined) await addBeside(to, root, fresh);
        return;
      }
      const bare = (p: object): object => ({
        ...seen(p),
        id: 0,
        sourceFilePath: 0,
      });
      const plain = { share: undefined, sourceFilePath: undefined };
      const saved = kept?.plans ?? [];
      const added: TrackedPlansFile['plans'] = [];
      for (const plan of (kept && plansOf(fresh)?.plans) ?? []) {
        const tag = `${plan.id}-${code(Buffer.from(JSON.stringify(seen(plan))))}`;
        const id = await firstFree(
          (n) => (n ? `${tag}${n > 1 ? `-${n}` : ''}` : plan.id),
          (id) => {
            const old = [...saved, ...added].find((p) => p.id === id);
            return old && isDeepStrictEqual(bare(old), bare(plan));
          },
        );
        if (id === undefined) continue;
        added.push(id === plan.id ? plan : { ...plan, ...plain, id });
      }
      if (kept && !added.length) return;
      const plans = [...saved, ...added];
      const text = JSON.stringify({ ...kept, plans });
      await addBeside(plansPath, root, kept ? Buffer.from(text) : fresh);
      const { getChatSearchService } = await import('../chat-search/service');
      getChatSearchService().archivedContainerUpdated(project, container);
    } catch (error) {
      logMainProcessWarn(
        `Couldn't add the payload of ${container}`,
        errorKindForLog(error),
      );
      throw new WorktreeArchiveRefusedError('payload-not-saved', NOT_ADDED);
    }
  });
}

export function broadcastArchivedContainersChanged(workspaceId: string): void {
  sendToAllWindows(IPC_CHANNELS.archivedContainersChanged, { workspaceId });
  requestDesktopSessionSnapshotInvalidation('archived-containers');
}

export async function setArchivedContainerLocked(
  projectId: string,
  containerId: string,
  locked: boolean,
): Promise<ArchivedContainerSummary> {
  return withArchivedContainerOperationLock(
    projectId,
    containerId,
    async () => {
      await waitForActiveArchiveCaptureWriters(
        getArchivedContainerDir(projectId, containerId),
      );
      const manifest = await readArchivedContainerManifest(
        projectId,
        containerId,
      );
      if (locked === (manifest.lockedAt !== undefined)) {
        return archivedContainerSummaryWithCost(manifest);
      }
      const result = await withWorkspaceMutationLock(projectId, async () => {
        await waitForActiveArchiveCaptureWriters(
          getArchivedContainerDir(projectId, containerId),
          { cancelUnclaimed: true },
        );
        await guardBotStorage(projectId, [
          getArchivedContainerManifestPath(projectId, containerId),
        ]);
        return setArchivedContainerLockedInDaemon(
          await prepareArchiveStorageTarget(manifest),
          locked,
        );
      });
      const committed = await readManifestFile(projectId, containerId);
      if (!result.changed) return archivedContainerSummaryWithCost(committed);
      const { getChatSearchService } = await import('../chat-search/service');
      getChatSearchService().archivedContainerUpdated(projectId, containerId);
      broadcastArchivedContainersChanged(projectId);
      return archivedContainerSummaryWithCost(committed);
    },
  );
}

interface ArchivedContainerDiscardPurge {
  readonly expectedIdentity: { dev: number; ino: number; birthtimeMs: number };
  readonly releaseGitState: (gitState: ArchivedGitState) => Promise<void>;
}

interface ArchivePurgeOptions {
  operation?: 'core.archive.container.delete';
  onlyIfDeleted?: boolean;
  preserveLegacyChats?: boolean;
  discard?: ArchivedContainerDiscardPurge;
  assertCanRemove?: () => void;
}

async function purgeArchivedContainerWithoutOperationLock(
  projectId: string,
  containerId: string,
  options?: ArchivePurgeOptions,
): Promise<boolean> {
  try {
    return await purgeArchivedContainerDirectory(
      projectId,
      containerId,
      options,
    );
  } finally {
    forgetCommittedContainerCount(projectId);
  }
}

export async function findWorktreeWithId(
  projectId: string,
  containerId: string,
): Promise<'listed' | 'not-listed' | 'unknown'> {
  const unknown = (reason: string): 'unknown' => {
    logMainProcessWarn(
      '[archived-containers] Could not tell if a worktree still has the ID of an archive, so its old chats are not removed',
      { reason, projectId, containerId },
    );
    return 'unknown';
  };
  try {
    const { worktrees, authority } = await readWorkspaceWorktreesDetailed(
      projectId,
      { persistRemovalCleanup: false },
    );
    if (
      worktrees.some((row) => isSavedReferenceOfWorktreeRow(row, containerId))
    )
      return 'listed';
    return authority === 'ok' ? 'not-listed' : unknown(authority);
  } catch (error) {
    return unknown(errorKindForLog(error));
  }
}

async function purgeArchivedContainerDirectory(
  projectId: string,
  containerId: string,
  options?: ArchivePurgeOptions,
): Promise<boolean> {
  const discard = options?.discard;
  let assertCanRemove = options?.assertCanRemove;
  const directory = getArchivedContainerDir(projectId, containerId);
  await guardBotStorage(projectId, [directory]);
  let manifest: ArchivedContainerManifest;
  try {
    manifest = await readManifestFile(projectId, containerId);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  if (options?.onlyIfDeleted === true && manifest.lockedAt !== undefined) {
    return false;
  }
  await requireArchivePurgeDaemon(options?.operation);
  let stagedGitState: ArchivedGitState | null = null;
  if (manifest.version === 3) {
    if (manifest.recovery.gitCleanupPending) {
      const { finishArchivedContainerRecovery } =
        await import('./archived-container-recovery');
      assertCanRemove?.();
      assertCanRemove = undefined;
      await finishArchivedContainerRecovery(manifest, {
        discardingArchive: true,
        ...(discard ? { abandonVerification: true } : {}),
      });
      await commitArchivedContainer(manifest);
      if (manifest.recovery.gitCleanupPending && !discard) {
        throw new Error(
          'Git registration cleanup is still pending. Retry after the source repository is available.',
        );
      }
    }
    const staged = await readArchivedGitStagedDescriptor(
      projectId,
      containerId,
      discard ? { readOnly: true, recoveryOnly: true } : undefined,
    );
    if (staged && staged.repositories.length > 0) {
      stagedGitState = {
        version: 1,
        diffFormatVersion: 1,
        repositories: staged.repositories,
      };
      if (!discard)
        await assertArchivedGitStatePurgeable({
          projectId,
          id: containerId,
          workspaceType: manifest.workspaceType,
          gitState: stagedGitState,
        });
    }
  }
  if (manifest.version === 2 && !discard) {
    await assertArchivedGitStatePurgeable(manifest);
  }
  const resumeArchivedChanges = await invalidateArchivedContainerChanges(
    projectId,
    containerId,
    { hold: true },
  );
  try {
    return await withWorkspaceMutationLock(projectId, async () => {
      assertCanRemove?.();
      await waitForActiveArchiveCaptureWriters(
        getArchivedContainerDir(projectId, containerId),
        { cancelUnclaimed: true },
      );
      const target = await prepareArchiveStorageTarget(manifest);
      assertCanRemove?.();
      let directoryRemovalStarted = false;
      try {
        const gitState =
          manifest.version === 2 ? manifest.gitState : stagedGitState;
        if (gitState) {
          await (discard
            ? discard.releaseGitState(gitState)
            : releaseArchivedGitState(gitState));
        } else {
          const discarded = await discardIncompleteArchivedGitCapture(
            projectId,
            containerId,
            { allowMissingWorktree: true },
          );
          if (!discarded) {
            throw new Error(
              'An incomplete archived Git capture requires recovery.',
            );
          }
        }
        const { getChatSearchService } = await import('../chat-search/service');
        try {
          await getChatSearchService().worktreeContainerPurged(
            projectId,
            containerId,
          );
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error('Failed to remove archived chat search rows:', error);
        }
        const worktreeWithId =
          manifest.kind === 'worktree' && options?.preserveLegacyChats !== true
            ? await findWorktreeWithId(projectId, manifest.id)
            : 'listed';
        const removesLegacyChats = worktreeWithId === 'not-listed';
        if (removesLegacyChats) {
          const { removeCodeReviewChatsForWorktree } =
            await import('./code-review-cleanup');
          const warnings = await removeCodeReviewChatsForWorktree(
            projectId,
            manifest.id,
          );
          if (warnings.length) throw new Error(warnings.join('\n'));
        }
        if (worktreeWithId !== 'listed' && manifest.restoredTo !== undefined) {
          const { transferPlanExploreTargets } =
            await import('./plan-explore-registry');
          await transferPlanExploreTargets(
            { projectId, worktreeId: manifest.id },
            { projectId, worktreeId: manifest.restoredTo.id },
          );
        }
        if (removesLegacyChats && manifest.restoredTo === undefined) {
          const planIds = (
            (await readCapturedTrackedPlansFile(projectId, containerId))
              ?.plans ?? []
          ).map((plan) => plan.id);
          const { removePlanExploreChatsForWorktree } =
            await import('./plan-explore-cleanup');
          const planWarnings = await removePlanExploreChatsForWorktree(
            projectId,
            manifest.id,
            planIds,
          );
          if (planWarnings.length) throw new Error(planWarnings.join('\n'));
        }
        directoryRemovalStarted = true;
        if (discard) {
          const current = await lstat(directory);
          if (
            !current.isDirectory() ||
            current.dev !== discard.expectedIdentity.dev ||
            current.ino !== discard.expectedIdentity.ino ||
            current.birthtimeMs !== discard.expectedIdentity.birthtimeMs
          )
            throw new Error(
              'The archived worktree changed identity; it was preserved.',
            );
        }
        await purgeArchivedContainerInDaemon(
          target,
          options?.onlyIfDeleted === true,
          options?.operation,
        );
      } catch (error) {
        const archiveStillExists = directoryRemovalStarted
          ? await access(directory)
              .then(() => true)
              .catch((accessError: unknown) => {
                if (
                  isErrnoException(accessError) &&
                  accessError.code === 'ENOENT'
                ) {
                  return false;
                }
                return true;
              })
          : true;
        const gitStateToRepin =
          manifest.version === 2 ? manifest.gitState : stagedGitState;
        if (gitStateToRepin && archiveStillExists && !discard) {
          await repinArchivedGitState(gitStateToRepin).catch((repinError) => {
            // eslint-disable-next-line no-console
            console.error(
              'Failed to re-pin archived Git refs after purge failed.',
              repinError,
            );
          });
        }
        if (archiveStillExists) throw error;
      }
      broadcastArchivedContainersChanged(projectId);
      return true;
    });
  } finally {
    resumeArchivedChanges();
  }
}

export async function purgeArchivedContainer(
  projectId: string,
  containerId: string,
  options?: Pick<
    ArchivePurgeOptions,
    'onlyIfDeleted' | 'operation' | 'assertCanRemove'
  >,
): Promise<boolean> {
  return withArchivedContainerOperationLock(projectId, containerId, () =>
    purgeArchivedContainerWithoutOperationLock(projectId, containerId, options),
  );
}

export async function purgeArchivedContainerForDiscard(
  projectId: string,
  containerId: string,
  discard: ArchivedContainerDiscardPurge,
): Promise<boolean> {
  return purgeArchivedContainerWithoutOperationLock(projectId, containerId, {
    discard,
  });
}

export async function purgeArchivedContainerAfterRestore(
  projectId: string,
  containerId: string,
): Promise<boolean> {
  return purgeArchivedContainerWithoutOperationLock(projectId, containerId, {
    preserveLegacyChats: true,
  });
}

export async function removeArchivedContainerPayloadsAfterPartialRestore(
  projectId: string,
  containerId: string,
): Promise<void> {
  await assertArchivedContainerDirectoryNotLinked(projectId, containerId);
  await waitForActiveArchiveCaptureWriters(
    getArchivedContainerDir(projectId, containerId),
  );
  const manifest = await readManifestFile(projectId, containerId);
  if (manifest.diskUsage !== undefined) {
    const { diskUsage: _diskUsage, ...unmeasuredManifest } = manifest;
    void _diskUsage;
    await commitArchivedContainer(unmeasuredManifest);
  }
  const store = archivedChatStorage(projectId, containerId);
  await rm(store.manifestPath, { force: true });
  await rm(store.directory, { recursive: true, force: true });
  await Promise.all([
    rm(getArchivedContainerChatsPath(projectId, containerId), { force: true }),
    rm(getArchivedContainerChatArchivesPath(projectId, containerId), {
      force: true,
    }),
    rm(getArchivedContainerSummaryPath(projectId, containerId), {
      force: true,
    }),
    rm(getArchivedContainerTrackedPlansPath(projectId, containerId), {
      force: true,
    }),
    rm(getArchivedContainerAttachmentsDir(projectId, containerId), {
      recursive: true,
      force: true,
    }),
    rm(getArchivedContainerWorkspaceRootDir(projectId, containerId), {
      recursive: true,
      force: true,
    }),
    rm(
      resolveArchivedContainerRelativePath(
        projectId,
        containerId,
        'provider-sessions',
      ),
      {
        recursive: true,
        force: true,
      },
    ),
  ]);
  const { scheduleArchivedContainerDiskUsage } =
    await import('./archived-container-disk-usage');
  scheduleArchivedContainerDiskUsage(projectId, containerId, {
    forceAfterCurrent: true,
  });
}
