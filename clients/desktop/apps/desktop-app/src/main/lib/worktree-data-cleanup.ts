import {
  beginDirectoryDeletion,
  directoryRemovalOutcome,
  drainDirectoryEffects,
} from './directory-effect-admission';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CodeGraphDaemonRoute } from '../code-graph/daemon-code-graph-route';
import { destructiveStep } from './w5-destructive-recovery';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { guardBotStorage, isCustomBotProject } from '../bots/bot-entry-guard';
import { assertCodeReviewStorageWriter } from './code-review-storage-admission';
import {
  runWithCapturedWorktreeKeys,
  worktreeStorageKey,
  type CapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { lstatOrNull } from '@canopy/core-runtime/node/worktree/discard-paths';
import { readArchivedContainerManifestFile } from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import { removeEntryCost } from '../cost-index/lifecycle';
import { getCodeGraphWorktreeLifecycle } from '@canopy/desktop-shared/node/code-graph/lifecycle';
import { cancelBuild } from '../code-graph/build-runner';
import {
  cancelCodeGraphReads,
  fenceCodeGraphReads,
} from '../code-graph/read-runner';
import { cancelCodeGraphFingerprint } from '../code-graph/fingerprint-runner';
import { cancelCodeGraphBuilds } from './code-graph-scheduler';
import { purgePersistedWorktreeObservabilityData } from '../observability/worktree-cleanup';
import { clearRemoteControlPrTracking } from '../services/pr-creation-progress';
import { clearPrMergeTracking } from '../services/pr-merge-progress';
import { cleanupWorktreeChatPluginDirs } from '../plugins/plugin-cleanup';
import { getBrowserService } from '../browser/browser-service-registry';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { panelLayoutPersistenceStore } from '../panels/persistence';
import { terminalPersistenceStore } from '../terminal/persistence';
import {
  BrowserRetirementTimeoutError,
  withBrowserRetirementDeadline,
} from './browser-retirement-deadline';
import { errorKindForLog } from './error-properties';
import { logMainProcessWarn } from './main-process-logging';
import { deleteHookRunLogsForWorktree } from './hook-log-store';
import {
  getArchivedContainerManifestPath,
  getEntryCostDir,
  getWorktreeBrowserStateFilePath,
  getWorktreeAttachmentsDir,
  getWorktreeDataDir,
  getWorktreeSummaryFilePath,
} from './paths';
import { deleteDetectedPlansForWorktree } from './detected-plan-persistence';
import {
  deleteTrackedPlansForWorktree,
  listTrackedPlans,
} from './plan-persistence';
import { deleteScriptRunLogsForWorktree } from './script-log-store';
import { deleteSplitPrMapForWorktree } from './split-pr-persistence';
import { getChatSearchService } from '../chat-search/service';
import { addMissingToArchive } from './archived-containers';
import { validateId } from './validation';
import { getWorktreeItemStore } from './worktree-item-store';
import { getChatScopeDeletion } from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { releaseCodeReviewTasks } from './code-review-deletion-fence';
import {
  deferUntilLocalFenceHolderEnds,
  runAsLocalFenceHolder,
} from '../app-advisor/local-fence-holder';

interface CleanupTask {
  label: string;
  run: () => Promise<void | string[]>;
  removes?: () => readonly string[];
}

export interface CleanupPersistedWorktreeDataOptions {
  archivedChatsWiped?: boolean;
  observabilityMode?: 'persisted-only' | 'live-service';
  chatSearchDisposition?: 'delete' | 'container-archived';
  containerId?: string;
  deferLocalWatcherCancellationCommit?: boolean;
  deferTerminalRecordRetirement?: boolean;
  purgeObservabilityData?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  captured?: CapturedWorktreeKeys;
  worktreeDataHoldHeld?: boolean;
  modeWriteHoldHeld?: boolean;
  onChatsRemoved?: () => void;
  failWhileChatsStay?: boolean;
  removeOwnerWithChats?: (removeChats: () => Promise<void>) => Promise<void>;
}

export class WorktreeChatsKeptError extends Error {
  constructor(readonly kept: readonly string[]) {
    super(`Some of its chats could not be deleted: ${kept.join(' ')}`);
    this.name = 'WorktreeChatsKeptError';
  }
}

interface NormalizedCleanupPersistedWorktreeDataOptions {
  archivedChatsWiped: boolean;
  observabilityMode: 'persisted-only' | 'live-service';
  chatSearchDisposition: 'delete' | 'container-archived';
  deferTerminalRecordRetirement: boolean;
  modeWriteHoldHeld: boolean;
  failWhileChatsStay: boolean;
  purgeObservabilityData?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
}

async function waitForE2eDeletionFenceCheckpoint(): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const rawDelay = process.env.CANOPY_E2E_WORKTREE_CLEANUP_FENCE_DELAY_MS;
  if (!rawDelay) return;
  const delayMs = Number(rawDelay);
  if (!Number.isInteger(delayMs) || delayMs <= 0 || delayMs > 10_000) return;
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

function getErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }

  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && code.trim().length > 0 ? code : null;
}

function sanitizeCleanupErrorMessage(message: string): string {
  return message
    .trim()
    .replace(/'\/[^'\n]+'/g, "'<path>'")
    .replace(/"\/[^"\n]+"/g, '"<path>"');
}

function buildCleanupWarning(label: string, error: unknown): string {
  const code = getErrorCode(error);
  let detail = 'unknown error';

  switch (code) {
    case 'EACCES':
      detail = 'permission denied';
      break;
    case 'EBUSY':
      detail = 'resource busy or locked';
      break;
    case 'ENOENT':
      detail = 'path not found';
      break;
    case 'EPERM':
      detail = 'operation not permitted';
      break;
    case 'EROFS':
      detail = 'read-only file system';
      break;
    case 'EXDEV':
      detail = 'cross-device operation not permitted';
      break;
    case 'ENOTEMPTY':
      detail = 'directory not empty';
      break;
    case 'ETXTBSY':
      detail = 'file is busy because it is being executed';
      break;
    default:
      if (error instanceof Error && error.message.trim().length > 0) {
        detail = sanitizeCleanupErrorMessage(error.message);
      } else if (typeof error === 'string' && error.trim().length > 0) {
        detail = sanitizeCleanupErrorMessage(error);
      }
      break;
  }

  return `Failed to remove ${label} for this worktree: ${detail}`;
}

function normalizeCleanupOptions(
  options: CleanupPersistedWorktreeDataOptions | undefined,
): NormalizedCleanupPersistedWorktreeDataOptions {
  return {
    archivedChatsWiped: options?.archivedChatsWiped ?? false,
    observabilityMode: options?.observabilityMode ?? 'persisted-only',
    chatSearchDisposition: options?.chatSearchDisposition ?? 'delete',
    deferTerminalRecordRetirement:
      options?.deferTerminalRecordRetirement ?? false,
    modeWriteHoldHeld: options?.modeWriteHoldHeld ?? false,
    failWhileChatsStay: options?.failWhileChatsStay ?? false,
    purgeObservabilityData: options?.purgeObservabilityData,
  };
}

function buildCleanupTasks(
  projectId: string,
  worktreeId: string,
  options: NormalizedCleanupPersistedWorktreeDataOptions,
): CleanupTask[] {
  const isArchived = async (): Promise<boolean> => {
    if (options.chatSearchDisposition === 'container-archived') return true;
    for (const id of [worktreeId, worktreeStorageKey(projectId, worktreeId)]) {
      const record = getArchivedContainerManifestPath(projectId, id);
      try {
        if ((await lstatOrNull(dirname(record))) === null) continue;
        const { kind, restoredTo } = await readArchivedContainerManifestFile(
          projectId,
          id,
          record,
        );
        if (kind === 'worktree' && restoredTo === undefined) return true;
      } catch (error) {
        logMainProcessWarn('Archive record unreadable', errorKindForLog(error));
        return true;
      }
    }
    return false;
  };
  return [
    {
      label: 'chat search index',
      run: (): Promise<void> => {
        if (options.chatSearchDisposition === 'container-archived') {
          return getChatSearchService().worktreeContainerArchived(
            projectId,
            worktreeId,
          );
        } else {
          return getChatSearchService().deleteWorktreeDocs(
            projectId,
            worktreeId,
          );
        }
      },
    },
    {
      label: 'worktree summary',
      removes: () => [getWorktreeSummaryFilePath(projectId, worktreeId)],
      run: (): Promise<void> =>
        rm(getWorktreeSummaryFilePath(projectId, worktreeId), {
          force: true,
        }),
    },
    {
      label: 'entry cost',
      removes: () => [getEntryCostDir(projectId, worktreeId)],
      run: (): Promise<void> => removeEntryCost(projectId, worktreeId),
    },
    {
      label: 'attachments',
      removes: () => [getWorktreeAttachmentsDir(projectId, worktreeId)],
      run: (): Promise<void> =>
        rm(getWorktreeAttachmentsDir(projectId, worktreeId), {
          recursive: true,
          force: true,
        }),
    },
    {
      label: 'workflow assistant scopes',
      run: async (): Promise<void> => {
        const { getWorkflowChatRegistry } =
          await import('../pipeline-editor/workflow-chat-registry');
        await getWorkflowChatRegistry().retireWorkflowChatScopesForWorktree(
          projectId,
          worktreeId,
        );
      },
    },
    {
      label: 'browser tab state',
      removes: () => [getWorktreeBrowserStateFilePath(projectId, worktreeId)],
      run: async (): Promise<void> => {
        const { retireRemovedBrowserTask } =
          await import('../browser/browser-profile-lifecycle');
        const retirement = await withBrowserRetirementDeadline(() =>
          retireRemovedBrowserTask(projectId, worktreeId),
        ).then(
          () => null,
          (error: unknown) => ({ error }),
        );
        await getBrowserService()?.destroyWorktree(projectId, worktreeId, {
          clearStorage: false,
          deletingTarget: true,
        });
        await rm(getWorktreeBrowserStateFilePath(projectId, worktreeId), {
          force: true,
        });
        if (!retirement) return;
        if (retirement.error instanceof BrowserRetirementTimeoutError) {
          logMainProcessWarn(
            'Worktree cleanup deferred browser profile retirement',
            { operation: 'worktree_data_cleanup', code: retirement.error.code },
          );
          return;
        }
        throw retirement.error instanceof Error
          ? retirement.error
          : new Error(String(retirement.error));
      },
    },
    {
      label: 'code graph engine',
      run: async (): Promise<void> => {
        cancelCodeGraphBuilds(projectId, worktreeId);
        await cancelCodeGraphReads(`${projectId}/${worktreeId}`);
        await cancelCodeGraphFingerprint(`${projectId}/${worktreeId}`);
        await cancelBuild(`${projectId}/${worktreeId}`);
        await (
          getDaemonDomainRoute<CodeGraphDaemonRoute>(
            DAEMON_DOMAIN_IDS.codeGraph,
          ) ?? (await import('../code-graph/daemon-code-graph-route'))
        ).drainDaemonCodeGraphWorktree(projectId, worktreeId);
        await getCodeGraphWorktreeLifecycle().closeWorktree(
          projectId,
          worktreeId,
        );
      },
    },
    {
      label: 'legacy review chats',
      run: async (): Promise<string[]> => {
        const drain = async (): Promise<void> => {
          const { drainCodeReviewForDeletion } =
            await import('../canopy-runtime/core-review-scheduler');
          await drainCodeReviewForDeletion(projectId, worktreeId);
        };
        if (await isArchived()) {
          await drain();
          return [];
        }
        const { mayHaveReviewChat, removeCodeReviewChatsForWorktree } =
          await import('./code-review-cleanup');
        if (!options.failWhileChatsStay) {
          await drain();
          return removeCodeReviewChatsForWorktree(projectId, worktreeId);
        }
        const kept: string[] = [];
        let warnings: string[] = [];
        try {
          await drain();
          warnings = await removeCodeReviewChatsForWorktree(
            projectId,
            worktreeId,
            (warning) => kept.push(warning),
          );
        } catch (error) {
          if (!(await mayHaveReviewChat(projectId, worktreeId))) throw error;
          kept.push(buildCleanupWarning('legacy review chats', error));
        }
        if (kept.length > 0) throw new WorktreeChatsKeptError(kept);
        return warnings;
      },
    },
    {
      label: 'tracked plans',
      run: async (): Promise<string[]> => {
        const {
          releasePlanFileSyncForWorktree,
          removePlanChatsOrKeep,
          removePlanExploreChatsForWorktree,
        } = await import('./plan-explore-cleanup');
        if (await isArchived()) {
          releasePlanFileSyncForWorktree(projectId, worktreeId);
          await deleteTrackedPlansForWorktree(projectId, worktreeId);
          return [];
        }
        const kept: string[] = [];
        const warnings = options.failWhileChatsStay
          ? await removePlanChatsOrKeep(projectId, worktreeId, (warning) =>
              kept.push(warning),
            )
          : await removePlanExploreChatsForWorktree(
              projectId,
              worktreeId,
              await listTrackedPlans(projectId, worktreeId).then(
                (plans) => plans.map(({ id }) => id),
                () => [],
              ),
            );
        if (kept.length > 0) throw new WorktreeChatsKeptError(kept);
        await deleteTrackedPlansForWorktree(projectId, worktreeId);
        return warnings;
      },
    },
    {
      label: 'detected plans',
      run: (): Promise<void> =>
        deleteDetectedPlansForWorktree(projectId, worktreeId),
    },
    {
      label: 'script run logs',
      run: (): Promise<void> =>
        deleteScriptRunLogsForWorktree(projectId, worktreeId),
    },
    {
      label: 'split map',
      run: (): Promise<void> =>
        deleteSplitPrMapForWorktree(projectId, worktreeId),
    },
    {
      label: 'hook run logs',
      run: (): Promise<void> =>
        deleteHookRunLogsForWorktree(projectId, worktreeId),
    },
    {
      label: 'worktree metadata',
      removes: () => [getWorktreeDataDir(projectId, worktreeId)],
      run: async (): Promise<void> => {
        assertCodeReviewStorageWriter(
          'code_review_state',
          'main/lib/worktree-data-cleanup',
        );
        if (!options.deferTerminalRecordRetirement)
          await terminalPersistenceStore.retireTerminalRecord({
            projectId,
            worktreeId,
          });
        panelLayoutPersistenceStore.cancelPendingWrite(projectId, worktreeId);
        const {
          hasConfirmedWorktreeDataHold,
          keepsData,
          queueWorktreeDataPurge,
        } = await import('./worktree-data-purge-queue');
        let panelLayoutCleaned = false;
        if (hasConfirmedWorktreeDataHold(projectId, worktreeId)) {
          try {
            await panelLayoutPersistenceStore.cleanupWorktreeLayout(
              projectId,
              worktreeId,
              worktreeStorageKey(projectId, worktreeId),
            );
            panelLayoutCleaned = true;
          } catch {}
        }
        if (!panelLayoutCleaned) {
          const tracksPlans = await keepsData({ projectId, worktreeId });
          await queueWorktreeDataPurge({
            projectId,
            worktreeId,
            ...(tracksPlans ? {} : { includePanelLayout: true }),
          }).catch((queueError: unknown) => {
            logMainProcessWarn(
              'Failed to queue deferred panel-layout cleanup for deleted worktree.',
              {
                error:
                  queueError instanceof Error
                    ? queueError.message
                    : String(queueError),
              },
            );
          });
        }
        await panelLayoutModePersistenceStore.cancelPendingInitialization(
          projectId,
          worktreeId,
          { bestEffortOutboxPrune: true },
        );
        await drainDirectoryEffects(getWorktreeDataDir(projectId, worktreeId));
        return getWorktreeItemStore().purge({
          scope: 'worktree',
          workspaceId: projectId,
          worktreeId,
        });
      },
    },
    {
      label: 'chat plugin state',
      run: (): Promise<void> =>
        Promise.resolve(cleanupWorktreeChatPluginDirs(projectId, worktreeId)),
    },
    {
      label: 'agent observability records',
      run: async (): Promise<void> => {
        if (options.observabilityMode === 'live-service') {
          const purgeObservabilityData = options.purgeObservabilityData;
          if (!purgeObservabilityData) {
            throw new Error(
              'live-service observability cleanup requires a purge implementation',
            );
          }

          await purgeObservabilityData(projectId, worktreeId);
          return;
        }

        const { peekObservabilityService } = await import('../observability');
        const liveService = peekObservabilityService();
        if (liveService) {
          await liveService.purgePersistedWorktreeData(projectId, worktreeId);
          return;
        }
        await purgePersistedWorktreeObservabilityData(projectId, worktreeId);
      },
    },
  ];
}

export async function cleanupPersistedWorktreeData(
  projectId: string,
  worktreeId: string,
  options?: CleanupPersistedWorktreeDataOptions,
): Promise<string[]> {
  const captured = options?.captured;
  if (!captured) return cleanupWithFenceHolder(projectId, worktreeId, options);
  if (
    captured.workspaceId !== projectId ||
    captured.worktreeId !== worktreeId
  ) {
    throw new Error('Captured worktree keys belong to another worktree');
  }
  return runWithCapturedWorktreeKeys(captured, () =>
    cleanupWithFenceHolder(projectId, worktreeId, options),
  );
}

async function cleanupWithFenceHolder(
  projectId: string,
  worktreeId: string,
  options?: CleanupPersistedWorktreeDataOptions,
): Promise<string[]> {
  validateId(worktreeId, 'worktreeId');
  const path = getWorktreeDataDir(projectId, worktreeId);
  if (isCustomBotProject(projectId))
    await guardBotStorage(
      projectId,
      buildCleanupTasks(
        projectId,
        worktreeId,
        normalizeCleanupOptions(options),
      ).flatMap((task) => task.removes?.() ?? []),
    );
  const directory = beginDirectoryDeletion(path);
  try {
    if (options?.deferLocalWatcherCancellationCommit)
      return await cleanupPersistedWorktreeDataAsHolder(
        projectId,
        worktreeId,
        options,
      );
    return await runAsLocalFenceHolder(() =>
      cleanupPersistedWorktreeDataAsHolder(projectId, worktreeId, options),
    );
  } finally {
    directory.settle(
      options?.deferTerminalRecordRetirement
        ? 'abandoned'
        : await directoryRemovalOutcome(path),
    );
  }
}

async function cleanupPersistedWorktreeDataAsHolder(
  projectId: string,
  worktreeId: string,
  options?: CleanupPersistedWorktreeDataOptions,
): Promise<string[]> {
  validateId(worktreeId, 'worktreeId');
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  const watcherService = getAppAdvisorWatcherService();
  const scope = { projectId, worktreeId };
  let worktreeDataRemoved = false;
  const releaseCodeGraphReadFence = fenceCodeGraphReads(
    `${projectId}/${worktreeId}`,
  );
  let releaseModeWriteHold: () => void = () => undefined;
  let releaseWorktreeDataHold: () => void = () => undefined;
  try {
    if (!options?.modeWriteHoldHeld) {
      releaseModeWriteHold =
        await panelLayoutModePersistenceStore.holdForCleanup(
          projectId,
          worktreeId,
          { bestEffortOutboxPrune: true },
        );
    }
    if (!options?.worktreeDataHoldHeld) {
      const { holdWorktreeDataInWorkspaceDeletion } =
        await import('./w5-workspace-directory-removal');
      const scoped = await holdWorktreeDataInWorkspaceDeletion(
        projectId,
        worktreeId,
        worktreeStorageKey(projectId, worktreeId),
      );
      if (scoped !== null) {
        releaseWorktreeDataHold = scoped;
      } else {
        const { holdWorktreeDataForCleanup } =
          await import('./worktree-data-purge-queue');
        releaseWorktreeDataHold = await holdWorktreeDataForCleanup(
          projectId,
          worktreeId,
        );
      }
    }
  } catch (error) {
    releaseWorktreeDataHold();
    releaseModeWriteHold();
    releaseCodeGraphReadFence();
    throw error;
  }
  try {
    await watcherService.cancelLocalScope(projectId, worktreeId);
    const cleanup = async (): Promise<string[]> => {
      clearRemoteControlPrTracking(projectId, worktreeId);
      clearPrMergeTracking(projectId, worktreeId);
      const tasks = buildCleanupTasks(
        projectId,
        worktreeId,
        normalizeCleanupOptions(options),
      );
      const metadataTaskIndex = tasks.findIndex(
        (task) => task.label === 'worktree metadata',
      );
      const beforeMetadataTasks =
        metadataTaskIndex === -1
          ? tasks
          : tasks.filter((_, index) => index !== metadataTaskIndex);
      const metadataTasks =
        metadataTaskIndex === -1 ? [] : [tasks[metadataTaskIndex]];

      if (options?.chatSearchDisposition === 'container-archived')
        await addMissingToArchive(projectId, worktreeId, options.containerId);
      if (!options?.archivedChatsWiped) {
        const removeChats = (): Promise<void> =>
          wipeChatStateFirst(projectId, worktreeId);
        await (options?.removeOwnerWithChats?.(removeChats) ?? removeChats());
      }
      const cleanupWarnings: string[] = [];
      cleanupWarnings.push(...(await runCleanupTasks(beforeMetadataTasks)));
      options?.onChatsRemoved?.();
      await waitForE2eDeletionFenceCheckpoint();
      cleanupWarnings.push(...(await runCleanupTasks(metadataTasks)));

      return cleanupWarnings;
    };
    const warnings = options?.archivedChatsWiped
      ? await cleanup()
      : await getChatScopeDeletion().runWithScopeDeletion(scope, cleanup);
    worktreeDataRemoved = true;
    if (!options?.deferLocalWatcherCancellationCommit) {
      await watcherService.commitLocalScopeCancellation(projectId, worktreeId);
    }
    return warnings;
  } catch (error) {
    if (!worktreeDataRemoved) {
      await watcherService
        .releaseLocalScopeFence(projectId, worktreeId)
        .catch((releaseError: unknown) => {
          logMainProcessWarn(
            'Could not release the watcher fence or rescan after a failed cleanup.',
            errorKindForLog(releaseError),
          );
        });
    }
    throw error;
  } finally {
    releaseCodeGraphReadFence();
    releaseCodeReviewTasks(projectId, worktreeId);
    const releaseDataAndModeHolds = (): void => {
      releaseWorktreeDataHold();
      releaseModeWriteHold();
    };
    if (
      !worktreeDataRemoved ||
      !options?.deferLocalWatcherCancellationCommit ||
      !deferUntilLocalFenceHolderEnds(releaseDataAndModeHolds)
    ) {
      releaseDataAndModeHolds();
    }
  }
}

export async function rollbackWorkEntryWithCleanupHolds(
  projectId: string,
  worktreeId: string,
  removeRow: (removeChats?: () => Promise<void>) => Promise<unknown>,
  options: { readonly removesRowWithChats?: boolean } = {},
): Promise<void> {
  const removesRowWithChats = options.removesRowWithChats === true;
  let releaseModeHold: () => void = () => undefined;
  let releaseDataHold: () => void = () => undefined;
  let held = false;
  let holdFailure: { readonly error: unknown } | undefined;
  let rowRemoved = false;
  let cleanupRan = false;
  const removeOwnerWithChats = async (
    removeChats: () => Promise<void>,
  ): Promise<void> => {
    await removeRow(removeChats);
    rowRemoved = true;
  };
  try {
    try {
      releaseModeHold = await panelLayoutModePersistenceStore.holdForCleanup(
        projectId,
        worktreeId,
        { bestEffortOutboxPrune: true },
      );
      const { holdWorktreeDataForCleanup } =
        await import('./worktree-data-purge-queue');
      releaseDataHold = await holdWorktreeDataForCleanup(projectId, worktreeId);
      held = true;
      const warnings = await cleanupPersistedWorktreeData(
        projectId,
        worktreeId,
        {
          worktreeDataHoldHeld: true,
          modeWriteHoldHeld: true,
          ...(removesRowWithChats && { removeOwnerWithChats }),
        },
      );
      cleanupRan = warnings.length === 0;
    } catch (error) {
      if (removesRowWithChats && !rowRemoved) throw error;
      if (!held) holdFailure = { error };
      if (removesRowWithChats)
        logMainProcessWarn(
          'A removed Task left some of its saved data behind.',
          errorKindForLog(error),
        );
    }
    if (!cleanupRan) {
      const { queueWorktreeDataPurge } =
        await import('./worktree-data-purge-queue');
      await queueWorktreeDataPurge({
        projectId,
        worktreeId,
        includePanelLayoutMode: true,
        includePanelLayout: true,
      }).catch(() => undefined);
    }
    if (!rowRemoved) await removeRow();
    if (holdFailure) throw holdFailure.error;
  } finally {
    releaseDataHold();
    releaseModeHold();
  }
}

async function wipeChatStateFirst(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  await runSidecarStep('chat state', () =>
    getChatScopeDeletion().deleteScope({ projectId, worktreeId }),
  );
}

function runSidecarStep<T>(
  label: string,
  run: () => Promise<T>,
  options: { bestEffort?: boolean } = {},
): Promise<T> {
  return destructiveStep(`sidecar:${label}`, run, {
    bestEffort: options.bestEffort === true,
  });
}

async function runCleanupTasks(tasks: CleanupTask[]): Promise<string[]> {
  const results = await Promise.allSettled(
    tasks.map(async (task) => ({
      label: task.label,
      result: await runSidecarStep(task.label, task.run, {
        bestEffort: true,
      }),
    })),
  );

  const kept = results.flatMap((result) =>
    result.status === 'rejected' &&
    result.reason instanceof WorktreeChatsKeptError
      ? result.reason.kept
      : [],
  );
  if (kept.length > 0) throw new WorktreeChatsKeptError(kept);

  const warnings: string[] = [];
  results.forEach((result, index) => {
    if (result.status !== 'rejected') {
      if (Array.isArray(result.value.result)) {
        warnings.push(...result.value.result);
      }
      return;
    }

    const task = tasks[index];
    warnings.push(buildCleanupWarning(task.label, result.reason));
  });

  return warnings;
}
