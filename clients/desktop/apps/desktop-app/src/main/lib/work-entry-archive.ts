import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { assertWorktreeCanBeRemoved } from '@canopy/core-runtime/node/agent/session';
import {
  buildSessionKey,
  destroyWorktreeSessions,
  getActiveSessionInfos,
  markSessionTeardownCause,
} from '@canopy/core-runtime/node/agent/session';
import { notifyLedgerContainerArchived } from '../ledger/lifecycle';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';
import { workEntryLedgerIncarnation } from '../ledger/lifecycle-containers';
import { beginChatQueueScopeDeletion } from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { getChatStateService } from '../services/chat-state-service';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { captureWorkEntryArchivedContainer } from './archived-container-capture';
import { resolveContainerRetentionDays } from './archived-container-retention';
import {
  broadcastArchivedContainersChanged,
  withArchivedWorkspaceOperationLock,
} from './archived-containers';
import { readWorkEntryMeta, removeWorkEntryRow } from './cowork-work-entries';
import { cleanupPersistedWorktreeData } from './worktree-data-cleanup';
import { validateId } from './validation';
import { WorkspaceTargetAutoArchiveExcludedError } from './workspace-target-exclusion';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { runWithWorkspaceTargetActivityDeletion } from './workspace-activity';
import { runAsLocalFenceHolder } from '../app-advisor/local-fence-holder';

export interface ArchiveWorkEntryOptions {
  workspaceId: string;
  entryId: string;
  /** Fail before any destructive cleanup if retention cannot be prepared. */
  requireArchivedContainer?: boolean;
  lockAfterArchive?: boolean;
  expectedCreatedAt?: string;
  expectedLastTouchedAt?: string;
  revalidateAutoArchivePolicy?: () => Promise<{
    deleteBranch?: boolean;
  }>;
  /**
   * The caller's admission check, run under the drains and the archive lock
   * twice: before the first teardown, where a throw aborts with nothing
   * changed, and again after the session teardown, just before the capture,
   * where a throw keeps the entry and its data (only
   * its ephemeral sessions have stopped).
   */
  admit?: () => void | Promise<void>;
}

async function waitForE2eWorkEntryDeletionFenceCheckpoint(): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const rawDelay = process.env.CANOPY_E2E_WORK_ENTRY_DELETION_FENCE_DELAY_MS;
  if (!rawDelay) return;
  const delayMs = Number(rawDelay);
  if (!Number.isInteger(delayMs) || delayMs <= 0 || delayMs > 10_000) return;
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

async function injectE2eProviderEventDuringWorkEntryTeardown(
  workspaceId: string,
  entryId: string,
): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const chatId =
    process.env.CANOPY_E2E_WORK_ENTRY_DELETION_LATE_PROVIDER_CHAT_ID;
  if (!chatId) return;
  validateId(chatId, 'chatId');
  await getChatStateService().ingestProviderEvent({
    projectId: workspaceId,
    worktreeId: entryId,
    chatId,
    mutationId: `e2e-work-entry-delete-late-provider:${entryId}:${chatId}`,
    data: {
      type: 'claude_terminal_transcript_sync',
      messages: [
        {
          id: `${chatId}-late-provider-message`,
          role: 'assistant',
          blocks: [
            {
              type: 'text',
              text: 'Late provider output before deletion',
            },
          ],
          timestamp: Date.now(),
        },
      ],
    },
  });
}

/**
 * Tells the Ledger that a Bot or Cowork Work Entry was archived with
 * retention or permanently deleted, so its scope becomes read-only or retires.
 * Call only after the entry row is irreversibly removed. The participant
 * returns at once, so no deletion lock is held while it waits on storage.
 */
function notifyLedgerOfWorkEntryArchive(
  workspaceId: string,
  entry: { readonly id: string; readonly createdAt: string },
  retained: boolean,
): void {
  try {
    notifyLedgerContainerArchived(
      workEntryLedgerIncarnation(workspaceId, entry),
      { retained },
    );
  } catch {
    // The participant never throws. A defect in it must not fail a deletion
    // past its commit point; startup reconciliation settles the scope.
  }
}

async function archiveWorkEntryWithoutOperationLock({
  workspaceId,
  entryId,
  requireArchivedContainer = false,
  lockAfterArchive,
  expectedCreatedAt,
  expectedLastTouchedAt,
  revalidateAutoArchivePolicy,
  admit,
}: ArchiveWorkEntryOptions): Promise<{
  retained: boolean;
  warnings: string[];
}> {
  validateId(workspaceId, 'workspaceId');
  validateId(entryId, 'entryId');
  if (
    entryId === BOT_PRIMARY_SCOPE_ID &&
    botIdForProjectId(workspaceId)?.startsWith('bot_')
  ) {
    const { PrimaryChatProtectedError } = await import('../bots/primary-chat');
    throw new PrimaryChatProtectedError('archive');
  }
  if (
    // Default Bot only: protect its legacy global work-entry slot.
    workspaceId === APP_ADVISOR_PROJECT_ID &&
    entryId === APP_ADVISOR_WORKTREE_ID
  ) {
    throw new Error('The legacy App Advisor global slot cannot be deleted');
  }

  // A pure read: nothing is written before `admit` can refuse (CAN-9556).
  const entry = await readWorkEntryMeta(workspaceId, entryId);
  if (!entry) {
    throw new Error(`Unknown work entry ${entryId}`);
  }
  if (
    expectedCreatedAt !== undefined &&
    entry.createdAt !== expectedCreatedAt
  ) {
    throw new WorkspaceTargetAutoArchiveExcludedError(
      'The work entry identity changed before deletion',
    );
  }
  // Active agent/workflow work keeps its Work Entry until it has stopped.
  assertWorktreeCanBeRemoved(workspaceId, entryId);
  if (
    (expectedLastTouchedAt !== undefined || revalidateAutoArchivePolicy) &&
    entry.lastTouchedAt !== expectedLastTouchedAt
  ) {
    throw new WorkspaceTargetAutoArchiveExcludedError(
      'Auto Delete eligibility changed before deletion',
    );
  }
  await revalidateAutoArchivePolicy?.();
  const retentionDays = await resolveContainerRetentionDays(workspaceId);
  if (requireArchivedContainer && retentionDays === null) {
    throw new Error(
      'Cannot delete this Work Entry because deletion retention is unavailable.',
    );
  }
  await admit?.();

  let retained = false;
  const warnings: string[] = [];
  const chatStateService = getChatStateService();
  const scope = { projectId: workspaceId, worktreeId: entryId };
  await chatStateService.runWithScopeDeletionLifecycle(scope, async () => {
    const queueDeletion = beginChatQueueScopeDeletion(scope);
    let queueDeletionCommitted = false;
    let sessionsDestroyed = false;
    let entryRowRemoved = false;
    try {
      await waitForE2eWorkEntryDeletionFenceCheckpoint();
      await injectE2eProviderEventDuringWorkEntryTeardown(workspaceId, entryId);
      // Quiesce the runtime first so the capture observes the final persisted
      // transcript and telemetry state. A capture failure still leaves the live
      // row and all persisted entry data intact; only ephemeral sessions stop.
      try {
        for (const session of getActiveSessionInfos(workspaceId, entryId)) {
          try {
            markSessionTeardownCause(
              buildSessionKey(workspaceId, entryId, session.chatId),
              'archive',
            );
          } catch {
            // Cause bookkeeping is best-effort and cannot block archival.
          }
        }
      } catch {
        // Cause bookkeeping is best-effort and cannot block archival.
      }
      await destroyWorktreeSessions(workspaceId, entryId);
      sessionsDestroyed = true;
      await chatStateService.runWithScopeDeletion(scope, async () => {
        // Suspend local layout-mode writes BEFORE final admission and archive
        // capture (failing closed on outbox read error without committing an
        // archive, while preserving queued seeds if admission or archive
        // capture fails and leaves the row live). Once capture succeeds,
        // discard queued seeds and hold both local exclusion and the daemon's
        // dataCleanup fence through directory purge and registry row removal.
        const { panelLayoutModePersistenceStore } =
          await import('../panels/layout-mode-persistence');
        const modeHold =
          await panelLayoutModePersistenceStore.suspendForCleanup(
            workspaceId,
            entryId,
          );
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
          if (retentionDays !== null) {
            // Rule X (CAN-9618): until the row is removed, a failure leaves the
            // entry's row, chats and archive as they were, so this archive
            // starts no telemetry flush or drain before the capture succeeds.
            // The capture reads no telemetry state, so it needs no flush first,
            // as in deleteWorkEntry(). The session teardown above starts the
            // same best-effort flush as an ordinary session end, as on develop;
            // that is accepted window 10 in legacy-task-migration.ts (CAN-9653).
            await captureWorkEntryArchivedContainer({
              workspaceId,
              entryId,
              entryTitle: entry.title,
              entryCreatedAt: entry.createdAt,
              retentionDays,
              lockAfterArchive,
            });
            retained = true;
          }
          await modeHold.commitDiscard();
          await getTelemetrySyncService()
            .drainWorktreeForDeletion(workspaceId, entryId)
            .catch(() => undefined);
          const { holdWorktreeDataForCleanup } =
            await import('./worktree-data-purge-queue');
          releaseWorktreeDataHold = await holdWorktreeDataForCleanup(
            workspaceId,
            entryId,
          );
          const cleanup = await cleanupPersistedWorktreeData(
            workspaceId,
            entryId,
            {
              chatSearchDisposition: retained ? 'container-archived' : 'delete',
              deferLocalWatcherCancellationCommit: true,
              worktreeDataHoldHeld: true,
              modeWriteHoldHeld: true,
            },
          );
          warnings.push(...(cleanup ?? []));
          await removeWorkEntryRow(workspaceId, entryId);
          entryRowRemoved = true;
        } finally {
          releaseWorktreeDataHold();
          modeHold.release();
        }
        notifyLedgerOfWorkEntryArchive(workspaceId, entry, retained);
        endLiveShareOfRemovedEntry({ projectId: workspaceId, entryId });
        // Commit scheduler-backed watcher cancellation only after deletion
        // reaches its irreversible row-removal point.
        const { getAppAdvisorWatcherService } =
          await import('../app-advisor/watchers');
        await getAppAdvisorWatcherService().commitLocalScopeCancellation(
          workspaceId,
          entryId,
        );
        scheduleDesktopStructureChanged('structural.work-entry-archive');
      });
      queueDeletion.commit();
      queueDeletionCommitted = true;
    } catch (error) {
      const { getAppAdvisorWatcherService } =
        await import('../app-advisor/watchers');
      if (!entryRowRemoved) {
        await getAppAdvisorWatcherService().releaseLocalScopeFence(
          workspaceId,
          entryId,
        );
      }
      throw error;
    } finally {
      if (!queueDeletionCommitted) {
        queueDeletion.rollback({ sessionsDestroyed });
      }
    }
  });
  if (!isBotProjectId(workspaceId)) {
    // Keep the large standalone-chat service graph off Electron startup;
    // work-entry archival does not need it until cowork removal runs.
    const { emitStandaloneChatRemovals } =
      await import('../services/standalone-chat-service');
    emitStandaloneChatRemovals();
  }
  if (retained) broadcastArchivedContainersChanged(workspaceId);
  return { retained, warnings };
}

/** Automatic Work Entry archive operation. */
export async function archiveWorkEntry(
  options: ArchiveWorkEntryOptions,
): Promise<{ retained: boolean; warnings: string[] }> {
  if (
    options.entryId === BOT_PRIMARY_SCOPE_ID &&
    botIdForProjectId(options.workspaceId)?.startsWith('bot_')
  ) {
    const { PrimaryChatProtectedError } = await import('../bots/primary-chat');
    throw new PrimaryChatProtectedError('archive');
  }
  return getChatStateService().runWithScopeDeletionLifecycle(
    { projectId: options.workspaceId, worktreeId: options.entryId },
    () =>
      runWithWorkspaceTargetActivityDeletion(
        options.workspaceId,
        options.entryId,
        () =>
          withArchivedWorkspaceOperationLock(options.workspaceId, () =>
            runAsLocalFenceHolder(() =>
              archiveWorkEntryWithoutOperationLock(options),
            ),
          ),
      ),
  );
}
