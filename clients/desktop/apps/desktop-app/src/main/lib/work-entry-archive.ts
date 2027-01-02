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
import { workEntryLedgerIncarnation } from '@canopy/core-runtime/node/ledger/lifecycle-containers';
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
import { errorKindForLog } from './error-properties';
import { logMainProcessWarn } from './main-process-logging';
import { cleanupPersistedWorktreeData } from './worktree-data-cleanup';
import { WorkspaceTargetAutoArchiveExcludedError } from './workspace-target-exclusion';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { runWithWorkspaceTargetActivityDeletion } from './workspace-activity';
import { runAsLocalFenceHolder } from '../app-advisor/local-fence-holder';
import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';

export interface ArchiveWorkEntryOptions {
  workspaceId: string;
  entryId: string;
  requireArchivedContainer?: boolean;
  lockAfterArchive?: boolean;
  expectedCreatedAt?: string;
  expectedLastTouchedAt?: string;
  revalidateAutoArchivePolicy?: () => Promise<{
    deleteBranch?: boolean;
  }>;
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
  } catch {}
}

interface WorkEntryArchiveHostTypes {
  readonly entry: CoworkWorkEntryMeta;
  readonly chatCapture: ArchiveChatCapture;
}

type WorkEntryArchiveHost = WorkEntryArchiveHostPort<WorkEntryArchiveHostTypes>;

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
  teardownCheckpoint: waitForE2eWorkEntryDeletionFenceCheckpoint,
  markTeardownCause({ workspaceId, entryId }) {
    for (const session of getActiveSessionInfos(workspaceId, entryId)) {
      try {
        markSessionTeardownCause(
          buildSessionKey(workspaceId, entryId, session.chatId),
          'archive',
        );
      } catch {}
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
    const { emitStandaloneChatRemovals } =
      await import('../services/standalone-chat-service');
    emitStandaloneChatRemovals();
  },
  archivedChanged: (workspaceId) =>
    broadcastArchivedContainersChanged(workspaceId),
};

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
  const host: WorkEntryArchiveHost = {
    ...WORK_ENTRY_ARCHIVE_HOST,
    commitWatcherCancellation: withAppAdvisorWatchers((watchers, target) =>
      watchers.commitLocalScopeCancellation(target.workspaceId, target.entryId),
    ),
    releaseWatcherFence: withAppAdvisorWatchers((watchers, target) =>
      watchers
        .releaseLocalScopeFence(target.workspaceId, target.entryId)
        .catch((error: unknown) => {
          logMainProcessWarn(
            'Could not release the watcher fence or rescan after a failed archive.',
            errorKindForLog(error),
          );
          throw error;
        }),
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
