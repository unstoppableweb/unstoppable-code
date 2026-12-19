import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { assertWorktreeCanBeRemoved } from '@canopy/core-runtime/node/agent/session';
import {
  buildSessionKey,
  destroyWorktreeSessions,
  getActiveSessionInfos,
  markSessionTeardownCause,
} from '@canopy/core-runtime/node/agent/session';
import { archiveWorkEntryInCore } from '@canopy/core-runtime/node/work-entries/archive';
import type {
  WorkEntryArchiveHostPort,
  WorkEntryRemovalTarget,
} from '@canopy/core-runtime/node/work-entries/archive-host-port';
import { notifyLedgerContainerArchived } from '../ledger/lifecycle';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';
import { workEntryLedgerIncarnation } from '../ledger/lifecycle-containers';
import { beginChatQueueScopeDeletion } from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import type { ArchiveChatCapture } from '../canopy-runtime/daemon-chat-scope-route';
import {
  workEntryChatArchive,
  type WorkEntryChatArchive,
} from '../services/work-entry-chat-archive';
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
import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';

export interface ArchiveWorkEntryOptions {
  workspaceId: string;
  entryId: string;
  /**
   * Kept for callers. Retention always resolves to a number of days, so
   * there is nothing left for it to refuse.
   */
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

interface WorkEntryArchiveHostTypes {
  readonly entry: CoworkWorkEntryMeta;
  readonly chatCapture: ArchiveChatCapture;
}

type WorkEntryArchiveHost = WorkEntryArchiveHostPort<WorkEntryArchiveHostTypes>;

/**
 * The archive host's members that touch no watcher fence. The fence members
 * are bound in `archiveWorkEntryWithoutOperationLock`, inside its holder.
 */
const WORK_ENTRY_ARCHIVE_HOST: Omit<
  WorkEntryArchiveHost,
  'commitWatcherCancellation' | 'releaseWatcherFence'
> = {
  async primaryProtected() {
    const { PrimaryChatProtectedError } = await import('../bots/primary-chat');
    return new PrimaryChatProtectedError('archive');
  },
  legacySlotProtected: () =>
    new Error('The legacy App Advisor global slot cannot be deleted'),
  unknownEntry: (entryId) => new Error(`Unknown work entry ${entryId}`),
  identityChanged: () =>
    new WorkspaceTargetAutoArchiveExcludedError(
      'The work entry identity changed before deletion',
    ),
  eligibilityChanged: () =>
    new WorkspaceTargetAutoArchiveExcludedError(
      'Auto Delete eligibility changed before deletion',
    ),
  async readEntry({ workspaceId, entryId }) {
    const entry = await readWorkEntryMeta(workspaceId, entryId);
    if (!entry) return undefined;
    return {
      handle: entry,
      view: { createdAt: entry.createdAt, lastTouchedAt: entry.lastTouchedAt },
    };
  },
  retentionDays: (workspaceId) => resolveContainerRetentionDays(workspaceId),
  assertCanBeRemoved: ({ workspaceId, entryId }) =>
    assertWorktreeCanBeRemoved(workspaceId, entryId),
  beginQueueDeletion: ({ workspaceId, entryId }) =>
    beginChatQueueScopeDeletion({
      projectId: workspaceId,
      worktreeId: entryId,
    }),
  async teardownCheckpoint({ workspaceId, entryId }) {
    await waitForE2eWorkEntryDeletionFenceCheckpoint();
    await injectE2eProviderEventDuringWorkEntryTeardown(workspaceId, entryId);
  },
  markTeardownCause({ workspaceId, entryId }) {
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
  },
  destroySessions: ({ workspaceId, entryId }) =>
    destroyWorktreeSessions(workspaceId, entryId),
  async suspendModeWrites({ workspaceId, entryId }) {
    const { panelLayoutModePersistenceStore } =
      await import('../panels/layout-mode-persistence');
    return panelLayoutModePersistenceStore.suspendForCleanup(
      workspaceId,
      entryId,
    );
  },
  capture: ({ target, entry, retentionDays, lockAfterArchive, chatCapture }) =>
    captureWorkEntryArchivedContainer({
      captureChats: chatCapture,
      workspaceId: target.workspaceId,
      entryId: target.entryId,
      entryTitle: entry.title,
      entryCreatedAt: entry.createdAt,
      retentionDays,
      lockAfterArchive,
    }),
  // Not async: a synchronous throw from the service lookup still fails the
  // archive, as it did before the move; only the drain's rejection is ignored.
  drainTelemetry: ({ workspaceId, entryId }) =>
    getTelemetrySyncService().drainWorktreeForDeletion(workspaceId, entryId),
  async holdDataForCleanup({ workspaceId, entryId }) {
    const { holdWorktreeDataForCleanup } =
      await import('./worktree-data-purge-queue');
    return holdWorktreeDataForCleanup(workspaceId, entryId);
  },
  cleanupData: (
    { workspaceId, entryId },
    { chatSearchDisposition, archivedChatsWiped },
  ) =>
    cleanupPersistedWorktreeData(workspaceId, entryId, {
      chatSearchDisposition,
      deferLocalWatcherCancellationCommit: true,
      worktreeDataHoldHeld: true,
      archivedChatsWiped,
      modeWriteHoldHeld: true,
    }),
  removeRow: ({ workspaceId, entryId }) =>
    removeWorkEntryRow(workspaceId, entryId),
  notifyLedger: ({ workspaceId }, entry, retained) =>
    notifyLedgerOfWorkEntryArchive(workspaceId, entry, retained),
  endLiveShare: ({ workspaceId, entryId }) =>
    endLiveShareOfRemovedEntry({ projectId: workspaceId, entryId }),
  structureChanged: () =>
    scheduleDesktopStructureChanged('structural.work-entry-archive'),
  async emitStandaloneRemovals() {
    // Keep the large standalone-chat service graph off Electron startup;
    // work-entry archival does not need it until cowork removal runs.
    const { emitStandaloneChatRemovals } =
      await import('../services/standalone-chat-service');
    emitStandaloneChatRemovals();
  },
  archivedChanged: (workspaceId) =>
    broadcastArchivedContainersChanged(workspaceId),
};

/** A watcher fence call that loads the scheduler only when core reaches it. */
function withAppAdvisorWatchers(
  call: (
    watchers: ReturnType<typeof getAppAdvisorWatcherService>,
    target: WorkEntryRemovalTarget,
  ) => Promise<void>,
): (target: WorkEntryRemovalTarget) => Promise<void> {
  return async (target) => {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    await call(getAppAdvisorWatcherService(), target);
  };
}

async function archiveWorkEntryWithoutOperationLock(
  chats: WorkEntryChatArchive,
  options: ArchiveWorkEntryOptions,
): Promise<{
  retained: boolean;
  warnings: string[];
}> {
  const {
    workspaceId,
    entryId,
    lockAfterArchive,
    expectedCreatedAt,
    expectedLastTouchedAt,
    revalidateAutoArchivePolicy,
    admit,
  } = options;
  // The fence members stay in this body, so the lifecycle-port-callers
  // ratchet keeps them inside archiveWorkEntry's fence holder.
  const host: WorkEntryArchiveHost = {
    ...WORK_ENTRY_ARCHIVE_HOST,
    // Core commits scheduler-backed watcher cancellation only after deletion
    // reaches its irreversible row-removal point.
    commitWatcherCancellation: withAppAdvisorWatchers((watchers, target) =>
      watchers.commitLocalScopeCancellation(target.workspaceId, target.entryId),
    ),
    releaseWatcherFence: withAppAdvisorWatchers((watchers, target) =>
      watchers.releaseLocalScopeFence(target.workspaceId, target.entryId),
    ),
  };
  return archiveWorkEntryInCore(host, chats, {
    workspaceId,
    entryId,
    lockAfterArchive,
    expectedCreatedAt,
    expectedLastTouchedAt,
    revalidateAutoArchivePolicy,
    admit,
  });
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
  const scope = { projectId: options.workspaceId, worktreeId: options.entryId };
  const chats = workEntryChatArchive(scope, getChatStateService);
  return chats.runWithScopeDeletionLifecycle(() =>
    runWithWorkspaceTargetActivityDeletion(
      options.workspaceId,
      options.entryId,
      () =>
        withArchivedWorkspaceOperationLock(options.workspaceId, () =>
          runAsLocalFenceHolder(() =>
            archiveWorkEntryWithoutOperationLock(chats, options),
          ),
        ),
    ),
  );
}
