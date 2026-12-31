/*
 * The manual Work Entry Delete and Archive (CAN-10574), run under the host's
 * archive lock with a retirement the host prepared and checked. Every removal
 * lands in the archive: a "Deleted" item the sweep purges after
 * `retentionDays`, or a locked "Archived" item when the caller asked.
 */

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
  /** The row the retirement captured. */
  entry: { handle: T['entry']; view: WorkEntryRemovalEntryView };
  retentionDays: number;
  lockAfterArchive?: boolean;
  /** Runs after the registry recheck, and again right before the capture. */
  beforeTeardown?: () => void;
  /** Runs right before the commit sequence; a throw writes nothing. */
  confirmBeforeCommit?: () => Promise<void>;
  /** Runs once, right after the archive capture commits. */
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
  // Close-blocking work can start while the host waits for the archive lock;
  // refuse it here, before teardown would interrupt it.
  host.assertCanBeRemoved(target);
  const queueDeletion = host.beginQueueDeletion(target);
  let retained = false;
  let rowRemoved = false;
  let sessionsDestroyed = false;
  try {
    await host.teardownCheckpoint(target);
    // Session teardown stops running turns but destroys no persisted data:
    // transcripts stay and chats resume. So the next recheck runs after the
    // whole drain, before the first data step, rather than per session.
    await host.destroySessions(target);
    sessionsDestroyed = true;
    await chats.runWithScopeDeletion(async () => {
      // Suspend mode writes before the last checks and the capture: a refusal
      // or a failed capture or wipe leaves the row live with its queued seeds.
      const modeHold = await host.suspendModeWrites(target);
      let releaseDataHold: () => void = () => undefined;
      try {
        // The server confirms, then the local check runs again. Capture,
        // drain, purge and row removal then run as one commit sequence, so a
        // refusal never leaves an archive copy to undo.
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
        // From here the live data is deleted, so the archive is kept even if
        // a later step fails: it is then the only copy, and a retry resumes.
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

  // The row removal is the commit point. Settle the queue and publish the
  // committed removal before the independent cleanup participants run.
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
