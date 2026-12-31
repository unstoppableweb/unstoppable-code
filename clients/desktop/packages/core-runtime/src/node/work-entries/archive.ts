import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { validateId } from '../identifiers';
import type {
  WorkEntryArchiveHostPort,
  WorkEntryRemovalChats,
  WorkEntryRemovalHostTypes,
  WorkEntryRemovalTarget,
} from './archive-host-port';

/*
 * The automatic Work Entry archive in core (CAN-9998): the refusals, the
 * eligibility and policy revalidation, both admissions, the step order and
 * the commit point (the registry row's removal) that Electron main's
 * `archiveWorkEntry` ran, over its host's port. The caller holds the outer
 * holders (the chat scope deletion lifecycle, the target's activity
 * deletion, the archived-workspace operation lock and the local fence
 * holder) and selects `chats` once for the removal.
 */

export interface WorkEntryArchiveRequest {
  workspaceId: string;
  entryId: string;
  lockAfterArchive?: boolean;
  expectedCreatedAt?: string;
  expectedLastTouchedAt?: string;
  revalidateAutoArchivePolicy?: () => Promise<{ deleteBranch?: boolean }>;
  /**
   * The caller's admission check, run twice: before the first teardown, where
   * a throw aborts with nothing changed, and after the session teardown, just
   * before the capture, where a throw keeps the entry and its data.
   */
  admit?: () => void | Promise<void>;
}

export interface WorkEntryArchiveResult {
  retained: boolean;
  warnings: string[];
}

export async function archiveWorkEntryInCore<
  T extends WorkEntryRemovalHostTypes,
>(
  host: WorkEntryArchiveHostPort<T>,
  chats: WorkEntryRemovalChats<T>,
  request: WorkEntryArchiveRequest,
): Promise<WorkEntryArchiveResult> {
  const {
    workspaceId,
    entryId,
    lockAfterArchive,
    expectedCreatedAt,
    expectedLastTouchedAt,
    revalidateAutoArchivePolicy,
    admit,
  } = request;
  validateId(workspaceId, 'workspaceId');
  validateId(entryId, 'entryId');
  if (
    entryId === BOT_PRIMARY_SCOPE_ID &&
    botIdForProjectId(workspaceId)?.startsWith('bot_')
  ) {
    throw await host.primaryProtected();
  }
  if (
    // Default Bot only: protect its legacy global work-entry slot.
    workspaceId === APP_ADVISOR_PROJECT_ID &&
    entryId === APP_ADVISOR_WORKTREE_ID
  ) {
    throw host.legacySlotProtected();
  }

  const target: WorkEntryRemovalTarget = { workspaceId, entryId };
  // A pure read: nothing is written before `admit` can refuse (CAN-9556).
  const entry = await host.readEntry(target);
  if (!entry) throw host.unknownEntry(entryId);
  if (
    expectedCreatedAt !== undefined &&
    entry.view.createdAt !== expectedCreatedAt
  ) {
    throw host.identityChanged();
  }
  // Active agent/workflow work keeps its Work Entry until it has stopped.
  host.assertCanBeRemoved(target);
  if (
    (expectedLastTouchedAt !== undefined || revalidateAutoArchivePolicy) &&
    entry.view.lastTouchedAt !== expectedLastTouchedAt
  ) {
    throw host.eligibilityChanged();
  }
  await revalidateAutoArchivePolicy?.();
  const retentionDays = await host.retentionDays(workspaceId);
  await admit?.();

  let retained = false;
  const warnings: string[] = [];
  await chats.runWithScopeDeletionLifecycle(async () => {
    const queueDeletion = host.beginQueueDeletion(target);
    let queueDeletionCommitted = false;
    let sessionsDestroyed = false;
    let entryRowRemoved = false;
    try {
      await host.teardownCheckpoint(target);
      // Quiesce the runtime first so the capture observes the final persisted
      // transcript and telemetry state. A capture failure still leaves the live
      // row and all persisted entry data intact; only ephemeral sessions stop.
      try {
        host.markTeardownCause(target);
      } catch {
        // Cause bookkeeping is best-effort and cannot block archival.
      }
      await host.destroySessions(target);
      sessionsDestroyed = true;
      await chats.runWithScopeDeletion(async () => {
        // Suspend local layout-mode writes BEFORE final admission and archive
        // capture (failing closed on outbox read error without committing an
        // archive, while preserving queued seeds if admission, archive capture,
        // or the routed chat wipe fails and leaves the row live). Once
        // publication and chat wipe succeed, discard queued seeds and hold both
        // local exclusion and the daemon's dataCleanup fence through directory
        // purge and registry row removal.
        const modeHold = await host.suspendModeWrites(target);
        let releaseWorktreeDataHold: () => void = () => undefined;
        try {
          // The session teardown and suspension drain awaited only ephemeral
          // sessions and in-flight writes; admission is re-checked here,
          // immediately before capture, so a refusal releases the suspension,
          // preserves any queued layout-mode seed, and leaves the legacy task
          // as it was.
          // Accepted window (CAN-9553 Rule B): a caller's state can still
          // change between this check and the manifest publication inside the
          // capture; closing it needs a lock that caller's writers share with
          // this one.
          await admit?.();
          await chats.publish(async (chatCapture) => {
            // Rule X (CAN-9618): until the row is removed, a failure leaves the
            // entry's row, chats and archive as they were, so this archive
            // starts no telemetry flush or drain before the capture succeeds.
            // The capture reads no telemetry state, so it needs no flush first,
            // as in deleteWorkEntry(). The session teardown above starts the
            // same best-effort flush as an ordinary session end, as on develop;
            // that is accepted window 10 in legacy-task-migration.ts (CAN-9653).
            await host.capture({
              target,
              entry: entry.handle,
              retentionDays,
              lockAfterArchive,
              chatCapture,
            });
            retained = true;
          });
          await modeHold.commitDiscard();
          await host.drainTelemetry(target).catch(() => undefined);
          releaseWorktreeDataHold = await host.holdDataForCleanup(target);
          const cleanup = await host.cleanupData(target, {
            chatSearchDisposition: retained ? 'container-archived' : 'delete',
            archivedChatsWiped: chats.wiped,
          });
          warnings.push(...(cleanup ?? []));
          await host.removeRow(target);
          entryRowRemoved = true;
        } finally {
          releaseWorktreeDataHold();
          modeHold.release();
        }
        host.notifyLedger(target, entry.handle, retained);
        host.endLiveShare(target);
        // Commit scheduler-backed watcher cancellation only after deletion
        // reaches its irreversible row-removal point.
        await host.commitWatcherCancellation(target);
        host.structureChanged();
      });
      queueDeletion.commit();
      queueDeletionCommitted = true;
    } catch (error) {
      // Past row removal the error still propagates and the queue deletion
      // rolls back, as before the move (CAN-9998 keeps that quirk).
      if (!entryRowRemoved) await host.releaseWatcherFence(target);
      throw error;
    } finally {
      if (!queueDeletionCommitted) {
        queueDeletion.rollback({ sessionsDestroyed });
      }
    }
  });
  if (!isBotProjectId(workspaceId)) await host.emitStandaloneRemovals();
  if (retained) host.archivedChanged(workspaceId);
  return { retained, warnings };
}
