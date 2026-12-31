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

export interface WorkEntryArchiveRequest {
  workspaceId: string;
  entryId: string;
  lockAfterArchive?: boolean;
  expectedCreatedAt?: string;
  expectedLastTouchedAt?: string;
  revalidateAutoArchivePolicy?: () => Promise<{ deleteBranch?: boolean }>;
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
    workspaceId === APP_ADVISOR_PROJECT_ID &&
    entryId === APP_ADVISOR_WORKTREE_ID
  ) {
    throw host.legacySlotProtected();
  }

  const target: WorkEntryRemovalTarget = { workspaceId, entryId };
  const entry = await host.readEntry(target);
  if (!entry) throw host.unknownEntry(entryId);
  if (
    expectedCreatedAt !== undefined &&
    entry.view.createdAt !== expectedCreatedAt
  ) {
    throw host.identityChanged();
  }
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
      try {
        host.markTeardownCause(target);
      } catch {}
      await host.destroySessions(target);
      sessionsDestroyed = true;
      await chats.runWithScopeDeletion(async () => {
        const modeHold = await host.suspendModeWrites(target);
        let releaseWorktreeDataHold: () => void = () => undefined;
        try {
          await admit?.();
          await chats.publish(async (chatCapture) => {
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
        await host.commitWatcherCancellation(target);
        host.structureChanged();
      });
      queueDeletion.commit();
      queueDeletionCommitted = true;
    } catch (error) {
      if (!entryRowRemoved)
        await host.releaseWatcherFence(target).catch(() => undefined);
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
