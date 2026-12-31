import type { ArchiveChatCapture } from '../canopy-runtime/daemon-chat-scope-route';
import { ChatStorageV2 } from './chat-storage-v2';
// The desktop shim loads the chat storage host ports first (CAN-9199 S6b-2).
import {
  waitForActiveArchiveCaptureWriters,
  withArchiveCaptureReservation,
} from './chat-delta-journal/writer-lock';
import {
  captureArchivedWorkspaceRootPayload,
  restoreArchivedWorkspaceRootPayload,
  type ArchivedWorkspaceRepositoryRelocation,
} from './archived-workspace-root-payload';
import { migrateLegacyChatScope } from '../services/chat-state-v2-repository';
import {
  ChatStateV2Backend,
  type ChatReadSelection,
} from '../services/chat-state-v2-backend';
import { AsyncLocalStorage } from 'node:async_hooks';
import { archiveStorageRevision } from '@canopy/core-runtime/node/archive/storage-revision';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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
import { logMainProcessWarn } from './main-process-logging';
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
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans';
import { renameWithRetry } from './atomic-file';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { sendToAllWindows } from './window-send';
import { isTrackedPlansFile } from './plan-persistence';
import { rebaseArchivedManifestRepositoryPaths } from './archived-container-root-migration';
import {
  assertArchivedGitStatePurgeable,
  invalidateArchivedContainerChanges,
  discardIncompleteArchivedGitCapture,
  readArchivedGitStagedDescriptor,
  releaseArchivedGitState,
  repinArchivedGitState,
} from './archived-container-git';
import {
  prepareArchiveStorageTarget,
  publishArchiveInDaemon,
  type ArchivePublicationOperation,
  purgeArchivedContainerInDaemon,
  requireArchivePurgeDaemon,
  setArchivedContainerLockedInDaemon,
} from './daemon-archive-storage-route';
import { runArchiveIoRequest } from '../archive/archive-io-runner';
import { isWorkspaceWorktreeCurrent } from './workspace-persistence';
import { readMcpServersBefore } from './inherited-plugin-defaults-normalization';
import { readDestructiveRecoveryProtection } from './w5-destructive-recovery';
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
  /** For the manifest: see `ArchivedContainerManifestBase.projectMcpServers`. */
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

/** Ownership expires even for async descendants that outlive the operation. */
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

/** Read and validate a JSON file in place; missing or corrupt → null. */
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
        // Rename the one-use stage away before allowing a rollback. A late
        // daemon rename then cannot succeed. If it already won the race,
        // verify the exact image and finish the directory sync ourselves.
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
  // A custom Bot's archives sit in its folder (CAN-7448): every manifest
  // write (capture, lock, recovery, disk usage) runs the Bot storage guard.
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
  // A Windows confined read holds the manifest without delete sharing.
  // Keep the mutation lock and staged file through bounded sharing retries.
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

/**
 * Stages a capture directory and copies the required chat payloads.
 *
 * A committed manifest for the same container id means a previous delete
 * attempt already archived it and failed later (its live files may already be
 * gone) — that data is preserved and fresh copies merge over it, so retrying
 * a failed delete can never destroy the only surviving transcripts. Without a
 * committed manifest, managed payloads are recreated from scratch while staged
 * executions and workspace-root files are preserved: cleanup may already have
 * removed their live copies before a manifest commit failed.
 *
 * With `appendToCommittedCapture` (CAN-9637), a committed manifest for the
 * same incarnation marks that live cleanup may have started: the retry only
 * appends to the published chat capture and adds missing payload files, so
 * it can finish without replacing anything the archive already holds.
 */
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
    /**
     * The worktree captured, when its container is not named by its ID: an
     * archive a build before UUID IDs began sits under the row's old name.
     */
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
  // Defer the scheduler-backed service until archive capture establishes its
  // deletion fence; listing archived containers does not need this graph.
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  let costPrepared = false;
  try {
    await getAppAdvisorWatcherService().cancelLocalScope(
      projectId,
      sourceWorktreeId,
    );
    // Lazy to break the archived-container/chat-state initialization cycle:
    // chat-state cleanup and archive capture call back into this module.
    const { getChatStateService } =
      await import('../services/chat-state-service');
    await prepareEntryCostArchive(projectId, sourceWorktreeId);
    costPrepared = true;
    // Before the chats are copied: a fill after this read pins them first,
    // and those pins give them the same accounts under these defaults.
    const projectMcpServers = await readMcpServersBefore(projectId);
    // captureStorageScope flushes under the same lease as the copy. A separate
    // pre-flush would reject retries after source deletion, even when a durable
    // capture already holds the complete transcript.
    return await withWorkspaceMutationLock(projectId, async () => {
      await waitForActiveArchiveCaptureWriters(directory, {
        cancelUnclaimed: true,
      });
      let committed: ArchivedContainerManifest | undefined;
      try {
        const rawCommitted = await readManifestFileRaw(projectId, containerId);
        // If an earlier append left .append-intent.json behind (crash or
        // sharing error on container.json), persist its reconciliation to
        // container.json BEFORE replacing or clearing the intent so a refused
        // or no-op retry can never lose the earlier append's metadata.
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
      // Only this incarnation's unrestored archive is appended to; any other
      // committed capture keeps failing closed on a conflict.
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
            } catch {
              // Keep .append-intent.json on disk so readers still reconcile
              // counts and MCP defaults, and preserve the capture failure.
            }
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
      // Chats a retry adds over a committed capture saw these defaults; the
      // chats already there saw the committed ones. A retry that added none
      // keeps the committed record; otherwise only a record both saw stays,
      // and no record reads as an older archive's (CAN-7661).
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
      // BOTS-49: copying out of a custom Bot's folder needs an active Bot
      // (or, BOTS-27, one a delete archived), and no source may reach
      // through a link. A source outside the Bot
      // folder (the tracked plans file) is unchanged.
      await guardBotArchiveCapturePaths(projectId, [
        summarySource,
        trackedPlansSource,
        attachmentsSource,
      ]);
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
              keepExisting: append,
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
      // Cost is optional and the cost index's own (CAN-9905): core-daemon
      // keeps the sealed copy in its root, and a failure leaves the archive whole.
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
    await getAppAdvisorWatcherService().releaseLocalScopeFence(
      projectId,
      sourceWorktreeId,
    );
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

/** Atomically publishes a staged capture. This is the archive commit point. */
// The sidebar's presentation count (`countCommittedContainersCached`) treats
// a container whose manifest it has seen as committed until a purge forgets
// it: never remove this manifest without its directory except through a
// purge.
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
          // Preserve caller field updates (lock/unlock, diskUsage, restoreStaging)
          // while merging the strictly reconciled counts and MCP defaults so a
          // stale pre-wait or pre-reconciliation read can never drop an earlier
          // committed append before clearing .append-intent.json.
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
  // Archives made before the internal data-root migration still record the
  // old root; every reader sees their repository paths on the current root.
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
  // If Electron crashed mid-append after the daemon selected a retry batch
  // into chat-storage-v2, .append-intent.json remains and lets readers
  // observe consistent counts and MCP defaults without mutating on read.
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
    throw new Error(`Archived container ${containerId} was not found`);
  }
  return manifest;
}

/**
 * The manifest even after its retention window has lapsed, for callers acting
 * on an archive that is being removed, or redoing the archive that committed
 * it. Everywhere else an expired archive stays hidden.
 */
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

/**
 * Enumerates every archive directory as deletion-critical state. Unlike the
 * renderer-facing list, this fails closed when any directory is incomplete,
 * corrupt, or no longer matches its durable identity. `skipping` names
 * directories a caller removes before the deletion reads them (CAN-5337).
 */
export async function listArchivedContainerManifestsStrict(
  projectId: string,
  skipping: ReadonlySet<string> = new Set(),
): Promise<ArchivedContainerManifest[]> {
  validateId(projectId, 'projectId');
  await waitForWorkspaceMutation(projectId);
  const manifests: ArchivedContainerManifest[] = [];
  for (const entry of await safeReadDir(
    getArchivedContainersRootDir(projectId),
  )) {
    if (!entry.isDirectory() || skipping.has(entry.name)) continue;
    validateId(entry.name, 'containerId');
    manifests.push(await readManifestFile(projectId, entry.name));
  }
  return manifests.sort((left, right) =>
    right.archivedAt.localeCompare(left.archivedAt),
  );
}

export async function listArchivedContainers(
  projectId: string,
): Promise<ArchivedContainerSummary[]> {
  // Keep retention enforcement at the storage boundary so direct callers do
  // not accidentally expose expired containers. This unlocked pass only
  // detects expiry: the sweep lists again under the archive operation lock,
  // since a restore may commit `restoredTo` after this read. The dynamic
  // import avoids a module-initialization cycle: the retention sweep itself
  // uses the manifest and purge primitives from this module.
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
    // A purge that just failed is retried by the periodic sweep, not on every
    // listing: each attempt takes the archive operation lock and rereads
    // every manifest.
    if (hasExpiredPurgeToAttempt(projectId, expiredIds)) {
      await purgeExpiredArchivedContainersForWorkspace(projectId, now, {
        skipRecentFailures: true,
      });
    }
  }
  // Archives that predate disk-usage measurement (or whose post-commit
  // measurement never landed) are measured lazily in the background; the
  // result commits into the manifest and re-broadcasts so the UI fills in.
  // Dynamic import: the measurement module imports this module's commit and
  // lock primitives.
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

/**
 * Counts committed containers without parsing manifests — the sidebar calls
 * this for every workspace on each projects load. A directory counts once its
 * `container.json` exists; a corrupt-but-present manifest is still counted
 * here even though `listArchivedContainerManifests` would skip it.
 * Presentation reads may opt out of waiting for captures, accepting a count
 * that changes at commit. Lifecycle/deletion decisions must use the default.
 */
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
    } catch {
      // Manifest-less (uncommitted/janitor-pending) directories are invisible.
    }
  }
  return count;
}

interface CommittedContainerCount {
  /** The archive root's identity when `committed` was listed. */
  rootIdentity: string;
  /** Containers seen committed; a committed manifest is never removed alone. */
  committed: Set<string>;
}
const committedContainerCounts = new Map<string, CommittedContainerCount>();
/** Bumped by each forget, so a count that overlapped it is not kept. */
const committedContainerCountGenerations = new Map<string, number>();

/** Forget a workspace's cached presentation count (a purge may have run). */
function forgetCommittedContainerCount(projectId: string): void {
  committedContainerCounts.delete(projectId);
  committedContainerCountGenerations.set(
    projectId,
    (committedContainerCountGenerations.get(projectId) ?? 0) + 1,
  );
}

/**
 * The presentation count (`waitForMutation: false`) without re-checking every
 * committed container on each sidebar read. The archive root is still listed
 * on every read (one `readdir`), so an added or removed container directory
 * shows at once however coarse the volume's timestamps. A container seen
 * committed is not probed again: a committed manifest is only ever removed
 * with its directory, by a purge, which forgets this cache. Directories not
 * yet seen committed are probed each read, so a commit shows on the next one.
 * A changed root identity (a recreated root) starts over. Sidebar discovery
 * used to probe every container on every read, one `access` per archived
 * worktree (2026-12-07).
 */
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
    // No archive root (none yet, or the workspace is gone): keep nothing.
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
    } catch {
      // Manifest-less (uncommitted/janitor-pending) directories are invisible.
    }
  }
  // A purge that ran meanwhile may have left a directory without its
  // manifest: keep nothing from this count.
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
  // Reason codes and ids only: never file content, a path or a link target.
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

/**
 * Reads a file an archived-container reader resolved, refusing a symbolic
 * link anywhere from the container directory down to the file (CAN-7346).
 */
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

/**
 * Every removal below runs through the container directory, so a container
 * directory that is a symbolic link would point them at its target instead.
 */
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

/** Direct upgrade of old archive containers uses the same streaming migration
 * as live scopes. Once selected, v2 is the only archive transcript authority.
 */
export async function getArchivedContainerChatStorage(
  projectId: string,
  containerId: string,
): Promise<ChatStorageV2> {
  // A legacy read writes native storage. Keep it inside the same lifecycle
  // fence as restore/purge so deletion cannot race migration or be followed
  // by a migration recreating the removed container. This lock is reentrant
  // for restore callers that already own the workspace operation.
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
    await migrateLegacyChatScope(store, {
      tabs: getArchivedContainerChatsPath(projectId, containerId),
      archives: getArchivedContainerChatArchivesPath(projectId, containerId),
      journal: join(
        getArchivedContainerDir(projectId, containerId),
        'chat-journal.jsonl',
      ),
    });
    return store;
  });
}

/**
 * Read-only membership check for a replay: whether the archive's native
 * storage holds the chat, as a tab or an archived transcript. It reads only
 * the authority manifest and the committed indexes, through the storage's
 * lease-free reader, never through the chat state backend, whose load can
 * resume an interrupted migration and its cleanup. So it writes nothing. An
 * archive without a v2 manifest (legacy storage, or a migration that never
 * published) answers false, and callers fail safe.
 */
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

/**
 * Whether the archive's chats are already in native v2 storage (CAN-9908):
 * reads only the authority manifest, so it writes nothing. A legacy archive
 * is migrated by its first read in main, the archive's only writer.
 */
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

/** Missing or corrupt captured plans degrade to an empty file, like live reads. */
export async function readArchivedContainerTrackedPlans(
  projectId: string,
  containerId: string,
): Promise<TrackedPlansFile> {
  await readArchivedContainerManifest(projectId, containerId);
  return readCapturedTrackedPlansFile(projectId, containerId);
}

/**
 * The captured plans file without the manifest gate, for purges that already
 * hold the workspace mutation lock and may run after the archive expired.
 */
async function readCapturedTrackedPlansFile(
  projectId: string,
  containerId: string,
): Promise<TrackedPlansFile> {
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
  } catch {
    // Corrupt capture: fall through to the empty file.
  }
  return { version: 1, plans: [] };
}

export function broadcastArchivedContainersChanged(workspaceId: string): void {
  sendToAllWindows(IPC_CHANNELS.archivedContainersChanged, { workspaceId });
  // A retained container's count decides whether a temporary workspace still
  // lists; the shared rail reads that from the session snapshot.
  requestDesktopSessionSnapshotInvalidation('archived-containers');
}

/**
 * Locks or unlocks a committed container. Locking stamps `lockedAt` so the
 * retention sweep skips it; unlocking clears the stamp and restarts the full
 * `retentionDays` window from the unlock time (never the original archive
 * time). Expired-but-unlocked containers are invisible everywhere else, so
 * they cannot be locked either.
 */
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
      // Break the archived-container ↔ chat-search initialization cycle; the
      // search service imports archive enumeration during startup.
      const { getChatSearchService } = await import('../chat-search/service');
      getChatSearchService().archivedContainerUpdated(projectId, containerId);
      broadcastArchivedContainersChanged(projectId);
      return archivedContainerSummaryWithCost(committed);
    },
  );
}

/**
 * CAN-5338: a user-confirmed discard of a retained archive whose permanent
 * deletion cannot finish. The abandoned Git validation is skipped and refs are
 * released best effort, never re-pinned; everything else is the ordinary
 * purge's. Reached only through {@link purgeArchivedContainerForDiscard}.
 */
interface ArchivedContainerDiscardPurge {
  /** The container directory's stat identity the user confirmed. */
  readonly expectedIdentity: { dev: number; ino: number; birthtimeMs: number };
  /** Releases what it can and never throws. */
  readonly releaseGitState: (gitState: ArchivedGitState) => Promise<void>;
}

interface ArchivePurgeOptions {
  /** Only the explicit IPC command uses delete. Internal purges stay on storage. */
  operation?: 'core.archive.container.delete';
  onlyIfDeleted?: boolean;
  preserveLegacyChats?: boolean;
  discard?: ArchivedContainerDiscardPurge;
}

async function purgeArchivedContainerWithoutOperationLock(
  projectId: string,
  containerId: string,
  options?: ArchivePurgeOptions,
): Promise<boolean> {
  // A purge that stops partway can leave a directory without its manifest.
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

async function purgeArchivedContainerDirectory(
  projectId: string,
  containerId: string,
  options?: ArchivePurgeOptions,
): Promise<boolean> {
  const discard = options?.discard;
  const directory = getArchivedContainerDir(projectId, containerId);
  // Nothing of a custom Bot's archive is removed through a link, or for a Bot
  // that is gone or hidden by Labs (CAN-7448). An archived Bot passes.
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
      // Intentional local import breaks the archive/recovery initialization
      // cycle; build:e2e verifies this module resolves in packaged bytecode.
      const { finishArchivedContainerRecovery } =
        await import('./archived-container-recovery');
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
    // The manifest is the durable identity record for retained refs. If it
    // cannot be verified, preserve both the archive and refs for recovery.
    await assertArchivedGitStatePurgeable(manifest);
  }
  // Archived-changes reads wait for the workspace mutation lock. Drain and
  // hold them before acquiring that lock so purge cannot deadlock with a read.
  const resumeArchivedChanges = await invalidateArchivedContainerChanges(
    projectId,
    containerId,
    { hold: true },
  );
  try {
    return await withWorkspaceMutationLock(projectId, async () => {
      await waitForActiveArchiveCaptureWriters(
        getArchivedContainerDir(projectId, containerId),
        { cancelUnclaimed: true },
      );
      const target = await prepareArchiveStorageTarget(manifest);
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
        // Keep the existing search-index ordering contract: purge documents
        // while the committed container is still readable, then remove it.
        const { getChatSearchService } = await import('../chat-search/service');
        try {
          await getChatSearchService().worktreeContainerPurged(
            projectId,
            containerId,
          );
        } catch (error) {
          // The archive is canonical and the search index is rebuildable. A
          // worker shutdown or saturated derived-index queue must not abort the
          // durable purge or cause released Git refs to be re-pinned.
          // eslint-disable-next-line no-console
          console.error('Failed to remove archived chat search rows:', error);
        }
        if (
          manifest.kind === 'worktree' &&
          options?.preserveLegacyChats !== true
        ) {
          // Deferred to keep archive enumeration free of review-chat service
          // initialization; packaged build coverage verifies this chunk.
          const { removeCodeReviewChatsForWorktree } =
            await import('./code-review-cleanup');
          const warnings = await removeCodeReviewChatsForWorktree(
            projectId,
            manifest.id,
          );
          if (warnings.length) throw new Error(warnings.join('\n'));
        }
        if (
          manifest.kind === 'worktree' &&
          options?.preserveLegacyChats !== true &&
          manifest.restoredTo !== undefined
        ) {
          // A restored archive's legacy plan chats belong to the restored
          // worktree. Restore commits `restoredTo` before it moves their
          // registry rows, so finish that (owner-checked, idempotent) move
          // instead of reclaiming them; a failure keeps the archive.
          const { transferPlanExploreTargets } =
            await import('./plan-explore-registry');
          await transferPlanExploreTargets(
            { projectId, worktreeId: manifest.id },
            { projectId, worktreeId: manifest.restoredTo.id },
          );
        }
        if (
          manifest.kind === 'worktree' &&
          options?.preserveLegacyChats !== true &&
          manifest.restoredTo === undefined
        ) {
          // Archiving kept the worktree's legacy plan chats; reclaim them from
          // the captured plan ids (plus the registry sweep). Deferred like the
          // review cleanup: it pulls in live session teardown.
          const planIds = (
            await readCapturedTrackedPlansFile(projectId, containerId)
          ).plans.map((plan) => plan.id);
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
          // The confirmed directory only. The manifest goes last, so a crash
          // leaves an archive that still lists, and a retry finishes it.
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
          await runArchiveIoRequest({
            version: 1,
            type: 'reset-directory',
            requestId: randomUUID(),
            operationId: `archive:${projectId}:${containerId}:discard-contents`,
            projectId,
            containerId,
            expectedCreatedAt: manifest.createdAt,
            input: {
              path: directory,
              allowedRoot: getArchivedContainersRootDir(projectId),
              preserveNames: ['container.json'],
            },
          });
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
        // A discard never re-pins: its abandoned refs may name a gone source.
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
  options?: Pick<ArchivePurgeOptions, 'onlyIfDeleted' | 'operation'>,
): Promise<boolean> {
  return withArchivedContainerOperationLock(projectId, containerId, () =>
    purgeArchivedContainerWithoutOperationLock(projectId, containerId, options),
  );
}

/**
 * CAN-5338: the retained archive discard's purge, for a caller that already
 * holds the container operation lock. Only `retained-archive-discard.ts` may
 * import it (see the import-boundary test): the retention sweep, restore and
 * Auto Delete keep the ordinary purge and its Git validation.
 */
export async function purgeArchivedContainerForDiscard(
  projectId: string,
  containerId: string,
  discard: ArchivedContainerDiscardPurge,
): Promise<boolean> {
  return purgeArchivedContainerWithoutOperationLock(projectId, containerId, {
    discard,
  });
}

/** Called only by restore while it already owns the container operation lock. */
export async function purgeArchivedContainerAfterRestore(
  projectId: string,
  containerId: string,
): Promise<boolean> {
  return purgeArchivedContainerWithoutOperationLock(projectId, containerId, {
    preserveLegacyChats: true,
  });
}

/** Caller holds the workspace archive operation lock throughout the sweep. */
export async function removeIncompleteArchivedContainers(
  projectId: string,
  olderThanMs: number,
  now = Date.now(),
): Promise<number> {
  validateId(projectId, 'projectId');
  return withWorkspaceMutationLock(projectId, async () => {
    let removed = 0;
    const recoveryProtection =
      await readDestructiveRecoveryProtection(projectId);
    for (const entry of await safeReadDir(
      getArchivedContainersRootDir(projectId),
    )) {
      if (!entry.isDirectory()) continue;
      try {
        validateId(entry.name, 'containerId');
      } catch {
        continue;
      }
      const manifestPath = getArchivedContainerManifestPath(
        projectId,
        entry.name,
      );
      const manifestInfo = await stat(manifestPath).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      // The janitor owns only disposable manifest-less staging directories. A
      // corrupt committed manifest is hidden from listings but preserved for
      // manual recovery. Likewise, staged executions or workspace-root files
      // may be the only surviving copies after cleanup succeeded but the
      // manifest commit failed.
      if (manifestInfo) continue;
      const directory = getArchivedContainerDir(projectId, entry.name);
      // A failed copy or publication can leave the only remaining checkout
      // bytes here. Neither a missing manifest nor age makes them disposable.
      if (
        (await safeReadDir(join(directory, 'recovery-files'))).length > 0 ||
        (await stat(join(directory, 'recovery.staged.json')).catch(
          (error: unknown) => {
            if (isErrnoException(error) && error.code === 'ENOENT') return null;
            throw error;
          },
        ))
      )
        continue;
      if (
        (
          await safeReadDir(
            getArchivedContainerExecutionsDir(projectId, entry.name),
          )
        ).length > 0 ||
        (
          await safeReadDir(
            getArchivedContainerWorkspaceRootDir(projectId, entry.name),
          )
        ).length > 0
      ) {
        continue;
      }
      const info = await stat(directory).catch(() => null);
      if (!info || now - info.mtimeMs < olderThanMs) continue;
      if (recoveryProtection.protects(entry.name)) {
        continue;
      }
      const stagedGitState = await readFile(
        getArchivedContainerGitStateStagedPath(projectId, entry.name),
        'utf8',
      ).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      if (stagedGitState !== null) {
        let mayRemove = false;
        try {
          mayRemove = await discardIncompleteArchivedGitCapture(
            projectId,
            entry.name,
          );
        } catch {
          // Invalid, ready, or teardown-bearing state is recovery material.
          mayRemove = false;
        }
        if (!mayRemove) continue;
      }
      await waitForActiveArchiveCaptureWriters(directory, {
        cancelUnclaimed: true,
      });
      await rm(directory, { recursive: true, force: true });
      removed += 1;
    }
    return removed;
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
  // Defer the disk-usage module to break its initialization cycle back through
  // archived-container manifest persistence in this module.
  const { scheduleArchivedContainerDiskUsage } =
    await import('./archived-container-disk-usage');
  scheduleArchivedContainerDiskUsage(projectId, containerId, {
    forceAfterCurrent: true,
  });
}
