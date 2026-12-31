import { createHash } from 'node:crypto';
import { lstat, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { getAppManagedChatWorkspaceDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import {
  acquireWorkspacePanelLayoutCleanupHolds,
  hasActiveWorkspacePanelLayoutHoldScope,
  removeWorkspaceWorktreeDataPreservingPanelLayout,
} from '../lib/w5-workspace-directory-removal';
import { countRunningBotTurns, getBotArchiveService } from './archive-host';
import {
  createBotDeletionService,
  type BotDeletionDependencies,
  type BotDeletionService,
} from './deletion';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './store-runtime';
import type * as DaemonBotShareRoute from '../lib/daemon-bots-share-route';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function removeTree(path: string): Promise<void> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      await unlink(path);
      return;
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  await rm(path, { recursive: true, force: true });
}

function daemonShareRoute(): Promise<typeof DaemonBotShareRoute> {
  return import('../lib/daemon-bots-share-route');
}

export const MAIN_BOT_DELETION_HOST: Pick<
  BotDeletionDependencies,
  | 'share'
  | 'hasRunningTurns'
  | 'listTasks'
  | 'archiveTask'
  | 'markSchedulesDeleted'
  | 'clearSchedulesDeletedReason'
  | 'countArchivedEntries'
  | 'retentionDays'
  | 'removeBotFiles'
  | 'withBotPurgeLayoutHolds'
> = {
  share: {
    takeDeleteAcceptance: async (botId) =>
      (await daemonShareRoute()).takeBotShareDeleteAcceptanceInDaemon(botId),
    stopForDelete: async (botId, acceptUnreadable) =>
      (await daemonShareRoute()).stopBotShareForDeleteInDaemon(
        botId,
        acceptUnreadable,
      ),
    runIfUnshared: () => Promise.resolve(false),
  },
  hasRunningTurns: async (projectId) =>
    (await countRunningBotTurns(projectId)) > 0,
  listTasks: async (projectId) => {
    const { listWorkEntries } = await import('../lib/cowork-work-entries');
    return (await listWorkEntries(projectId, { strictRead: true }))
      .map((entry) => entry.id)
      .filter((id) => id !== BOT_PRIMARY_SCOPE_ID);
  },
  archiveTask: async (projectId, entryId) => {
    const { archiveWorkEntry } = await import('../lib/work-entry-archive');
    const { retained } = await archiveWorkEntry({
      workspaceId: projectId,
      entryId,
      requireArchivedContainer: true,
    });
    if (!retained) throw new Error('The task was not kept in the archive.');
  },
  markSchedulesDeleted: async (botId, reason) =>
    (await import('../automations/service'))
      .getAutomationsService()
      .markBotSchedulesDeleted(botId, reason),
  clearSchedulesDeletedReason: async (botId) =>
    (await import('../automations/service'))
      .getAutomationsService()
      .clearBotSchedulesDeletedReason(botId),
  countArchivedEntries: async (projectId) => {
    const { listArchivedContainerManifestsStrict } =
      await import('../lib/archived-containers');
    return (await listArchivedContainerManifestsStrict(projectId)).filter(
      (manifest) => manifest.restoredTo === undefined,
    ).length;
  },
  retentionDays: async (projectId) => {
    const { resolveContainerRetentionDays } =
      await import('../lib/archived-container-retention');
    return resolveContainerRetentionDays(projectId, { strictRead: true });
  },
  withBotPurgeLayoutHolds: async (botId: BotId, run: () => Promise<void>) => {
    const projectId = projectIdForBotId(botId);
    const folder = getAppManagedChatWorkspaceDir(projectId);
    const layoutHolds = await acquireWorkspacePanelLayoutCleanupHolds(
      projectId,
      {
        workspaceDirectory: folder,
        extraWorktreeIds: [BOT_PRIMARY_SCOPE_ID, 'global', 'default'],
      },
    );
    try {
      await run();
      await layoutHolds.queueFailedForPostCommit();
    } finally {
      layoutHolds.releaseAll();
    }
  },
  removeBotFiles: async (botId: BotId) => {
    const { guardBotStorage } = await import('./bot-entry-guard');
    const projectId = projectIdForBotId(botId);
    const folder = getAppManagedChatWorkspaceDir(projectId);
    await guardBotStorage(projectId, [folder]);
    let folderStats;
    try {
      folderStats = await lstat(folder);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) {
        throw error;
      }
      folderStats = null;
    }
    if (folderStats !== null) {
      if (folderStats.isSymbolicLink()) {
        await unlink(folder);
      } else if (!folderStats.isDirectory()) {
        await rm(folder, { recursive: true, force: true });
      } else {
        const removeFolderEntries = async (): Promise<void> => {
          const children = await readdir(folder);
          for (const child of children) {
            const childPath = join(folder, child);
            if (child.toLowerCase() === 'worktree-data') {
              await removeWorkspaceWorktreeDataPreservingPanelLayout(
                projectId,
                folder,
                childPath,
              );
              continue;
            }
            await removeTree(childPath);
          }
          await rmdir(folder).catch(() => undefined);
        };
        if (hasActiveWorkspacePanelLayoutHoldScope(projectId)) {
          await removeFolderEntries();
        } else {
          const layoutHolds = await acquireWorkspacePanelLayoutCleanupHolds(
            projectId,
            {
              workspaceDirectory: folder,
              extraWorktreeIds: [BOT_PRIMARY_SCOPE_ID, 'global', 'default'],
            },
          );
          try {
            await removeFolderEntries();
          } finally {
            await layoutHolds.queueFailedForPostCommit();
            layoutHolds.releaseAll();
          }
        }
      }
    }
    const { removeDeletedBotMemory } =
      await import('../memory/local/memory-store');
    await removeDeletedBotMemory(botId);
  },
};

let singleton: BotDeletionService | null = null;

export function getBotDeletionService(): BotDeletionService {
  return (singleton ??= createBotDeletionService({
    ...MAIN_BOT_DELETION_HOST,
    store: getBotRegistryStore(),
    archive: getBotArchiveService(),
    tombstone: (botId, expectedRevision) => {
      const key = `bots.delete:${botId}:${expectedRevision}`;
      return getBotRegistryStore().delete(botId, expectedRevision, {
        scope: sha256(`desktop-host:bot-deletion\0${key}`),
        fingerprint: sha256(key),
      });
    },
    isEnabled: isBotsExperimentEnabled,
    log: (message, error) => logMainProcessWarn(`[bots] ${message}`, error),
  }));
}
