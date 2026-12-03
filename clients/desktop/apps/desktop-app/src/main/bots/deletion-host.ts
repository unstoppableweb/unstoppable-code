import { createHash } from 'node:crypto';
import { lstat, rm, unlink } from 'node:fs/promises';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { getAppManagedChatWorkspaceDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import { getBotArchiveService } from './archive-host';
import { createBotDeletionService, type BotDeletionService } from './deletion';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './registry-store';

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

let singleton: BotDeletionService | null = null;

export function getBotDeletionService(): BotDeletionService {
  return (singleton ??= createBotDeletionService({
    store: getBotRegistryStore(),
    archive: getBotArchiveService(),
    hasRunningTurns: async (projectId) =>
      (await import('../agents/session-manager'))
        .getAllActiveSessionInfos()
        .some((info) => info.projectId === projectId && info.turnActive),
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
    // Keyed per Bot and revision, so a retry after an unknown outcome
    // replays the same tombstone instead of writing a second one.
    tombstone: (botId, expectedRevision) => {
      const key = `bots.delete:${botId}:${expectedRevision}`;
      return getBotRegistryStore().delete(botId, expectedRevision, {
        scope: sha256(`desktop-host:bot-deletion\0${key}`),
        fingerprint: sha256(key),
      });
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
    removeBotFiles: async (botId: BotId) => {
      const { guardBotStorage } = await import('./bot-entry-guard');
      const projectId = projectIdForBotId(botId);
      const folder = getAppManagedChatWorkspaceDir(projectId);
      // Link-free and contained, as every other removal in the folder.
      await guardBotStorage(projectId, [folder]);
      await removeTree(folder);
      // `<data>/bots/<botId>/`: the Bot's memory, through its owner.
      const { removeDeletedBotMemory } =
        await import('../memory/local/edit-coordination');
      await removeDeletedBotMemory(botId);
    },
    isEnabled: isBotsExperimentEnabled,
    log: (message, error) => logMainProcessWarn(`[bots] ${message}`, error),
  }));
}
