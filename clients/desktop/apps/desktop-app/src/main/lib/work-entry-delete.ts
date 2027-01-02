import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { destroyWorktreeSessions } from '@canopy/core-runtime/node/agent/session';
import type {
  WorkEntryRemovalHostTypes,
  WorkEntryRemovalTarget,
} from '@canopy/core-runtime/node/work-entries/archive-host-port';
import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import { deleteWorkEntryInCore } from '@canopy/core-runtime/node/work-entries/delete';
import type { WorkEntryDeleteHostPort } from '@canopy/core-runtime/node/work-entries/delete-host-port';
import {
  listWorkEntries,
  removeWorkEntryRow,
  workEntryRegistryExists,
} from './cowork-work-entries';
import { assertWorktreeCanBeRemoved } from '@canopy/core-runtime/node/agent/session';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { cleanupPersistedWorktreeData } from './worktree-data-cleanup';
import { validateId } from './validation';
import {
  broadcastArchivedContainersChanged,
  isArchivedWorkspaceOperationLockHeld,
  withArchivedWorkspaceOperationLock,
} from './archived-containers';
import { resolveContainerRetentionDays } from './archived-container-retention';
import { captureWorkEntryArchivedContainer } from './archived-container-capture';
import {
  workEntryChatArchive,
  type WorkEntryChatArchive,
} from '../services/work-entry-chat-archive';
import { getChatStateService } from '../services/chat-state-service';
import {
  assertChatQueueScopeDeletable,
  beginChatQueueScopeDeletion,
} from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import type { ArchiveChatCapture } from '../canopy-runtime/daemon-chat-scope-route';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { notifyLedgerContainerArchived } from '../ledger/lifecycle';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';
import { workEntryLedgerIncarnation } from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { runAsLocalFenceHolder } from '../app-advisor/local-fence-holder';
import { KeyedAsyncLock } from './keyed-async-lock';
import { errorKindForLog } from './error-properties';
import {
  logMainProcessError,
  logMainProcessWarn,
} from './main-process-logging';

function notifyLedgerOfWorkEntryDeletion(
  workspaceId: string,
  entry: { readonly id: string; readonly createdAt: string },
  retained: boolean,
): void {
  try {
    notifyLedgerContainerArchived(
      workEntryLedgerIncarnation(workspaceId, entry),
      { retained },
    );
  } catch (error) {
    logMainProcessError('Could not notify Ledger of Work Entry removal', error);
  }
}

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

async function waitForE2eWorkEntryDeletionFenceCheckpoint(): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const rawDelay = process.env.CANOPY_E2E_WORK_ENTRY_DELETION_FENCE_DELAY_MS;
  if (!rawDelay) return;
  const delayMs = Number(rawDelay);
  if (!Number.isInteger(delayMs) || delayMs <= 0 || delayMs > 10_000) return;
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

interface WorkEntryDeletionRequest {
  workspaceId: string;
  entryId: string;
  lockAfterArchive?: boolean;
  commitRemoval?: (createdAt: string) => Promise<void>;
}

async function preflightWorkEntryDeletion({
  workspaceId,
  entryId,
}: WorkEntryDeletionRequest): Promise<{
  workspaceId: string;
  entryId: string;
  entry: Awaited<ReturnType<typeof listWorkEntries>>[number];
  retentionDays: number;
}> {
  validateId(workspaceId, 'workspaceId');
  validateId(entryId, 'entryId');
  if (
    entryId === BOT_PRIMARY_SCOPE_ID &&
    botIdForProjectId(workspaceId)?.startsWith('bot_')
  ) {
    const { PrimaryChatProtectedError } = await import('../bots/primary-chat');
    throw new PrimaryChatProtectedError('delete');
  }
  if (
    workspaceId === APP_ADVISOR_PROJECT_ID &&
    entryId === APP_ADVISOR_WORKTREE_ID
  ) {
    throw new Error('The legacy App Advisor global slot cannot be deleted');
  }
  const entries = await listWorkEntries(workspaceId, { strictRead: true });
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    throw new Error(`Unknown work entry ${entryId}`);
  }
  assertWorktreeCanBeRemoved(workspaceId, entryId);
  const retentionDays = await resolveContainerRetentionDays(workspaceId);
  return { workspaceId, entryId, entry, retentionDays };
}

type DeletionPreflight = Awaited<ReturnType<typeof preflightWorkEntryDeletion>>;
export type WorkEntryDeletionRetirement = DeletionPreflight;
interface WorkEntryDeleteTypes extends WorkEntryRemovalHostTypes {
  readonly entry: DeletionPreflight['entry'];
  readonly chatCapture: ArchiveChatCapture;
}
interface RetirementState {
  chats: WorkEntryChatArchive;
  consumed: boolean;
  rowRemoved: boolean;
  operationId: string | null;
}
const deletionPreparations = new KeyedAsyncLock();
const preparedDeletions = new WeakMap<
  WorkEntryDeletionRetirement,
  RetirementState
>();

export async function withWorkEntryDeletionRetirement<T>(
  request: WorkEntryDeletionRequest,
  operation: (
    retirement: WorkEntryDeletionRetirement | undefined,
  ) => Promise<T>,
  revalidate?: () => Promise<boolean>,
  beforeDispose?: () => void,
): Promise<T> {
  if (isArchivedWorkspaceOperationLockHeld(request.workspaceId))
    throw new Error(
      'Work Entry retirement must be prepared before the archive lock.',
    );
  return deletionPreparations.run(
    JSON.stringify([request.workspaceId, request.entryId]),
    async () => {
      if (revalidate && !(await revalidate())) return operation(undefined);
      const context = await preflightWorkEntryDeletion(request);
      assertChatQueueScopeDeletable({
        projectId: request.workspaceId,
        worktreeId: request.entryId,
      });
      return withWorkEntryDeletionLifecycle(
        request.workspaceId,
        request.entryId,
        async (chats) => {
          const state: RetirementState = {
            chats,
            consumed: false,
            rowRemoved: false,
            operationId: null,
          };
          const {
            prepareTaskBrowserRetirement,
            abortTaskBrowserRetirement,
            commitTaskBrowserRetirement,
          } = await import('../browser/browser-profile-lifecycle');
          let operationId: string | null = null;
          let prepared = false;
          let failed = false;
          try {
            if (revalidate && !(await revalidate()))
              return await operation(undefined);
            operationId = await (beforeDispose
              ? prepareTaskBrowserRetirement(
                  request.workspaceId,
                  request.entryId,
                  context.entry.createdAt,
                  beforeDispose,
                )
              : prepareTaskBrowserRetirement(
                  request.workspaceId,
                  request.entryId,
                  context.entry.createdAt,
                ));
            state.operationId = operationId;
            prepared = true;
            preparedDeletions.set(context, state);
            const result = await operation(context);
            return result;
          } catch (error) {
            failed = true;
            throw error;
          } finally {
            preparedDeletions.delete(context);
            if (!state.rowRemoved) {
              let releaseScopeFence = !prepared;
              try {
                if (prepared) {
                  await withArchivedWorkspaceOperationLock(
                    request.workspaceId,
                    async () => {
                      if (!(await workEntryRegistryExists(request.workspaceId)))
                        return;
                      const current = (
                        await listWorkEntries(request.workspaceId, {
                          strictRead: true,
                        })
                      ).find((entry) => entry.id === request.entryId);
                      if (current?.createdAt === context.entry.createdAt) {
                        releaseScopeFence = true;
                        if (operationId)
                          await abortTaskBrowserRetirement(operationId);
                      } else {
                        state.rowRemoved = true;
                        await commitTaskBrowserRetirement(
                          request.workspaceId,
                          request.entryId,
                          'owner_removed',
                          operationId,
                        ).catch((error: unknown) =>
                          logMainProcessError(
                            'Work Entry browser retirement remains pending',
                            error,
                          ),
                        );
                      }
                    },
                  );
                }
              } catch (cleanupError) {
                // eslint-disable-next-line no-unsafe-finally
                if (!failed) throw cleanupError;
                logMainProcessWarn(
                  'Could not settle a failed Work Entry deletion.',
                  errorKindForLog(cleanupError),
                );
              } finally {
                const { getAppAdvisorWatcherService } =
                  await import('../app-advisor/watchers');
                if (releaseScopeFence && !state.rowRemoved)
                  await getAppAdvisorWatcherService()
                    .releaseLocalScopeFence(
                      request.workspaceId,
                      request.entryId,
                    )
                    .catch((releaseError: unknown) => {
                      logMainProcessWarn(
                        'Could not release the watcher fence or rescan after a failed deletion.',
                        errorKindForLog(releaseError),
                      );
                    });
              }
            }
          }
        },
      );
    },
  );
}

export async function deleteWorkEntry({
  workspaceId,
  entryId,
  lockAfterArchive,
  commitRemoval,
  retirement,
  beforeTeardown,
  confirmBeforeCommit,
  onArchiveCommitted,
}: WorkEntryDeletionRequest & {
  retirement?: WorkEntryDeletionRetirement;
  confirmBeforeCommit?: () => Promise<void>;
  beforeTeardown?: () => void;
  onArchiveCommitted?: () => void;
}): Promise<{ browserCleanupPending: boolean }> {
  if (!retirement) {
    return withWorkEntryDeletionRetirement(
      { workspaceId, entryId },
      async (prepared) => {
        if (!prepared)
          throw new Error(
            'Work Entry deletion requires retirement preparation.',
          );
        return deleteWorkEntry({
          workspaceId,
          entryId,
          lockAfterArchive,
          retirement: prepared,
          commitRemoval,
          ...(beforeTeardown ? { beforeTeardown } : {}),
          ...(confirmBeforeCommit ? { confirmBeforeCommit } : {}),
          ...(onArchiveCommitted ? { onArchiveCommitted } : {}),
        });
      },
      undefined,
      beforeTeardown,
    );
  }
  const retirementState = preparedDeletions.get(retirement);
  if (
    !retirementState ||
    retirementState.consumed ||
    retirement.workspaceId !== workspaceId ||
    retirement.entryId !== entryId
  )
    throw new Error('Invalid or already consumed Work Entry retirement.');
  retirementState.consumed = true;
  const { entry, retentionDays } = retirement;
  const { chats } = retirementState;
  return withArchivedWorkspaceOperationLock(workspaceId, async () => {
    const host: WorkEntryDeleteHostPort<WorkEntryDeleteTypes> = {
      async readEntryStrict(target) {
        const row = (
          await listWorkEntries(target.workspaceId, { strictRead: true })
        ).find((candidate) => candidate.id === target.entryId);
        return row
          ? { handle: row, view: { createdAt: row.createdAt } }
          : undefined;
      },
      incarnationChanged: () =>
        new Error('The Work Entry changed before deletion.'),
      logError: (message, error) => logMainProcessError(message, error),
      async commitBrowserRetirement() {
        const { commitTaskBrowserRetirement } =
          await import('../browser/browser-profile-lifecycle');
        return commitTaskBrowserRetirement(
          workspaceId,
          entryId,
          'owner_removed',
          retirementState.operationId,
        );
      },
      markRowRemoved: () => {
        retirementState.rowRemoved = true;
      },
      assertCanBeRemoved: (target) =>
        assertWorktreeCanBeRemoved(target.workspaceId, target.entryId),
      beginQueueDeletion: (target) =>
        beginChatQueueScopeDeletion({
          projectId: target.workspaceId,
          worktreeId: target.entryId,
        }),
      teardownCheckpoint: waitForE2eWorkEntryDeletionFenceCheckpoint,
      async destroySessions(target) {
        await destroyWorktreeSessions(target.workspaceId, target.entryId);
      },
      async suspendModeWrites(target) {
        const { panelLayoutModePersistenceStore } =
          await import('../panels/layout-mode-persistence');
        return panelLayoutModePersistenceStore.suspendForCleanup(
          target.workspaceId,
          target.entryId,
        );
      },
      capture: (input) =>
        captureWorkEntryArchivedContainer({
          captureChats: input.chatCapture,
          workspaceId: input.target.workspaceId,
          entryId: input.target.entryId,
          entryTitle: input.entry.title,
          entryCreatedAt: input.entry.createdAt,
          retentionDays: input.retentionDays,
          ...(input.lockAfterArchive === undefined
            ? {}
            : { lockAfterArchive: input.lockAfterArchive }),
        }),
      drainTelemetry: (target) =>
        getTelemetrySyncService().drainWorktreeForDeletion(
          target.workspaceId,
          target.entryId,
        ),
      async holdDataForCleanup(target) {
        const { holdWorktreeDataForCleanup } =
          await import('./worktree-data-purge-queue');
        return holdWorktreeDataForCleanup(target.workspaceId, target.entryId);
      },
      cleanupData: (target, input) =>
        cleanupPersistedWorktreeData(target.workspaceId, target.entryId, {
          chatSearchDisposition: input.chatSearchDisposition,
          deferLocalWatcherCancellationCommit: true,
          worktreeDataHoldHeld: true,
          archivedChatsWiped: input.archivedChatsWiped,
          modeWriteHoldHeld: true,
        }),
      removeRow: (target) =>
        commitRemoval
          ? commitRemoval(entry.createdAt)
          : removeWorkEntryRow(target.workspaceId, target.entryId),
      notifyLedger: (target, row, retained) =>
        notifyLedgerOfWorkEntryDeletion(target.workspaceId, row, retained),
      endLiveShare: (target) =>
        endLiveShareOfRemovedEntry({
          projectId: target.workspaceId,
          entryId: target.entryId,
        }),
      commitWatcherCancellation: withAppAdvisorWatchers((watchers, target) =>
        watchers.commitLocalScopeCancellation(
          target.workspaceId,
          target.entryId,
        ),
      ),
      structureChanged: () =>
        scheduleDesktopStructureChanged('structural.work-entry-delete'),
      async emitStandaloneRemovals() {
        const { emitStandaloneChatRemovals } =
          await import('../services/standalone-chat-service');
        emitStandaloneChatRemovals();
      },
      archivedChanged: (changedWorkspaceId) =>
        broadcastArchivedContainersChanged(changedWorkspaceId),
    };
    return deleteWorkEntryInCore(host, chats, {
      target: { workspaceId, entryId },
      entry: { handle: entry, view: { createdAt: entry.createdAt } },
      retentionDays,
      ...(lockAfterArchive === undefined ? {} : { lockAfterArchive }),
      ...(beforeTeardown ? { beforeTeardown } : {}),
      ...(confirmBeforeCommit ? { confirmBeforeCommit } : {}),
      ...(onArchiveCommitted ? { onArchiveCommitted } : {}),
    });
  });
}

export function withWorkEntryDeletionLifecycle<T>(
  workspaceId: string,
  entryId: string,
  operation: (chats: WorkEntryChatArchive) => Promise<T>,
): Promise<T> {
  const chats = workEntryChatArchive(
    { projectId: workspaceId, worktreeId: entryId },
    getChatStateService,
  );
  return runAsLocalFenceHolder(() =>
    chats.runWithScopeDeletionLifecycle(() => operation(chats)),
  );
}
