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
import { getBotArchiveService } from './archive-host';
import {
  createBotDeletionService,
  type BotDeletionDependencies,
  type BotDeletionService,
} from './deletion';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './store-runtime';
import type * as DaemonBotShareRoute from '../lib/daemon-bots-share-route';
import { getAllActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';

/**
 * BOTS-27 (D6): the Bot deletion owner in Electron main, over the paths the
 * app already uses: the Bot archive (BOTS-56), the Work Entry archive, the
 * automations service, the archived-container store and the Bot registry.
 * Services load on first use, so building it loads none of them.
 */

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Remove `path` without following a link at its root; absent is fine. */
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

/** CAN-9910: core-daemon's share route; main has no share handlers. */
function daemonShareRoute(): Promise<typeof DaemonBotShareRoute> {
  return import('../lib/daemon-bots-share-route');
}

/**
 * What a Bot's deletion needs from Electron main: its share, chats, Tasks,
 * schedules, archive and files. The in-process deletion owner uses them, and
 * so does core-daemon's, through `owner.bots.delete.*` (CAN-9910 B3b).
 */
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
  // CAN-9594, CAN-9910: a delete's share steps run in core-daemon's per-Bot
  // share queue, the share record's one writer. A daemon that can't be
  // reached refuses the acceptance and fails the stop, so the delete stops.
  share: {
    takeDeleteAcceptance: async (botId) =>
      (await daemonShareRoute()).takeBotShareDeleteAcceptanceInDaemon(botId),
    stopForDelete: async (botId, acceptUnreadable) =>
      (await daemonShareRoute()).stopBotShareForDeleteInDaemon(
        botId,
        acceptUnreadable,
      ),
    // A failed restore's undo writes the tombstone back only inside the
    // share queue. Main can't run it in the daemon's queue, so the Bot stays
    // restored (the deletion owner logs it), as on core-daemon's own delete.
    runIfUnshared: () => Promise.resolve(false),
  },
  hasRunningTurns: (projectId) =>
    Promise.resolve().then(() =>
      getAllActiveSessionInfos().some(
        (info) => info.projectId === projectId && info.turnActive,
      ),
    ),
  listTasks: async (projectId) => {
    const { listWorkEntries } = await import('../lib/cowork-work-entries');
    // Strict: an unreadable registry must refuse a delete or a purge,
    // never read as "no Tasks".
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
  // Strict: unreadable settings refuse the purge (the next sweep tries
  // again) rather than purge on a default window.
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
    // Link-free and contained, as every other removal in the folder.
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
        // Delegate daemon-owned panel-layout.json removal (including the
        // Primary scope) under confirmed dataCleanup holds so Electron main
        // never unlinks panel-layout.json directly (CAN-9905). When called
        // inside `withBotPurgeLayoutHolds`, reuse the outer hold scope so holds
        // stay active until `purgeDeleted` commits.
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
    // `<data>/bots/<botId>/`: the Bot's memory, through its owner.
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
    // Keyed per Bot and revision, so a retry after an unknown outcome
    // replays the same tombstone instead of writing a second one.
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
