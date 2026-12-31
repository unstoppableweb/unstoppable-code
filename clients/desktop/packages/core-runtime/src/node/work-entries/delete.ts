import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  WorkEntryRemovalChats,
  WorkEntryRemovalEntryView,
  WorkEntryRemovalHostTypes,
  WorkEntryRemovalTarget,
} from './archive-host-port';
import type { WorkEntryDeleteHostPort } from './delete-host-port';

export interface WorkEntryDeleteRequest<T extends WorkEntryRemovalHostTypes> {
  target: WorkEntryRemovalTarget;
  entry: { handle: T['entry']; view: WorkEntryRemovalEntryView };
  retentionDays: number;
  lockAfterArchive?: boolean;
  beforeTeardown?: () => void;
  confirmBeforeCommit?: () => Promise<void>;
  onArchiveCommitted?: () => void;
}

export async function deleteWorkEntryInCore<
  T extends WorkEntryRemovalHostTypes,
>(
  host: WorkEntryDeleteHostPort<T>,
  chats: WorkEntryRemovalChats<T>,
  request: WorkEntryDeleteRequest<T>,
): Promise<{ browserCleanupPending: boolean }> {
  const { target, entry, retentionDays, lockAfterArchive } = request;
  const { beforeTeardown, confirmBeforeCommit, onArchiveCommitted } = request;
  const current = await host.readEntryStrict(target);
  if (!current || current.view.createdAt !== entry.view.createdAt) {
    throw host.incarnationChanged();
  }
  beforeTeardown?.();
  host.assertCanBeRemoved(target);
  const queueDeletion = host.beginQueueDeletion(target);
  let retained = false;
  let rowRemoved = false;
  let sessionsDestroyed = false;
  try {
    await host.teardownCheckpoint(target);
    await host.destroySessions(target);
    sessionsDestroyed = true;
    await chats.runWithScopeDeletion(async () => {
      const modeHold = await host.suspendModeWrites(target);
      let releaseDataHold: () => void = () => undefined;
      try {
        if (confirmBeforeCommit) await confirmBeforeCommit();
        beforeTeardown?.();
        await chats.publish(async (chatCapture) => {
          await host.capture({
            target,
            entry: entry.handle,
            retentionDays,
            ...(lockAfterArchive === true ? { lockAfterArchive: true } : {}),
            ...(chatCapture === undefined ? {} : { chatCapture }),
          });
          retained = true;
          onArchiveCommitted?.();
        });
        await modeHold.commitDiscard();
        await host.drainTelemetry(target).catch(() => undefined);
        releaseDataHold = await host.holdDataForCleanup(target);
        await host.cleanupData(target, {
          chatSearchDisposition: retained ? 'container-archived' : 'delete',
          archivedChatsWiped: chats.wiped,
        });
        await host.removeRow(target);
        rowRemoved = true;
        host.markRowRemoved();
      } finally {
        releaseDataHold();
        modeHold.release();
      }
    });
  } catch (error) {
    if (!rowRemoved) throw error;
    host.logError('Work Entry scope cleanup failed after removal', error);
  } finally {
    if (!rowRemoved) queueDeletion.rollback({ sessionsDestroyed });
  }

  try {
    queueDeletion.commit();
  } catch (error) {
    host.logError('Could not settle the removed Work Entry queue', error);
  }
  host.notifyLedger(target, entry.handle, retained);
  host.endLiveShare(target);
  try {
    host.structureChanged();
  } catch (error) {
    host.logError('Could not schedule the Work Entry removal sync', error);
  }
  if (!isBotProjectId(target.workspaceId)) {
    try {
      await host.emitStandaloneRemovals();
    } catch (error) {
      host.logError('Could not publish standalone chat removal', error);
    }
  }
  if (retained) {
    try {
      host.archivedChanged(target.workspaceId);
    } catch (error) {
      host.logError('Could not publish Archived list changes', error);
    }
  }

  let browserCleanupPending = true;
  try {
    browserCleanupPending = await host.commitBrowserRetirement();
  } catch (error) {
    host.logError('Work Entry browser retirement remains pending', error);
  }
  try {
    await host.commitWatcherCancellation(target);
  } catch (error) {
    host.logError('Could not finish Work Entry watcher cancellation', error);
  }
  return { browserCleanupPending };
}
