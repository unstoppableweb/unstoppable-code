import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  IdentifierValidationError,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import { unacceptedEndRowIds } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import type {
  ChatScopeKey,
  PinnedChatScopeKey,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { W5WorkEntryHost } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { WorkEntryWorkspaceRefusedError } from '@canopy/core-runtime/node/work-entries/lifecycle';
import type { CoworkUnstartedSend } from '@canopy/protocol/canopy-core';
import {
  requireCoworkWorkspaceInDaemon,
  type DaemonCoworkFolderCheckOptions,
} from './cowork-folder-check';

/*
 * CAN-9912 L6 (stacked on CAN-6995 #12932): `core.workspace.cowork.send.rollback`
 * on core-daemon.
 *
 * Mirrors Electron main's `core.workspace.cowork.send.rollback` handler once
 * the daemon owns Cowork chat storage (`chat_storage_v2` /
 * `chat_storage_manifests`):
 * 1. Only the launching desktop's proven peer may call it.
 * 2. Resolves and authorizes the Cowork workspace via the exact same
 *    `requireCoworkWorkspaceInDaemon` rule as `core.workspace.cowork.folder.check`
 *    (including legacy standalone ID resolution, Bot refusal, W5 index +
 *    manifest check, and organization eligibility).
 * 3. Inside the daemon chat host's exclusive rollback fence (matching main's
 *    `ChatStateService.runWithScopeDeletion`), removes `chatId` only if it has
 *    no active turn (other than a failed unaccepted end for `userMessageId`),
 *    no queued input, and no messages outside `userMessageId` and its failed
 *    unaccepted end rows. An absent scope is left absent on disk.
 * 4. When `entryCreatedAt` is supplied, conditionally removes the matching
 *    Work Entry incarnation through core-daemon's admitted `work_entries`
 *    co-writer only if the chat scope now holds zero live tabs and zero
 *    archived chats.
 */

export interface DaemonCoworkSendRollbackOptions {
  readonly folderCheck: DaemonCoworkFolderCheckOptions;
  readonly workEntries: Pick<W5WorkEntryHost, 'removeIfUnstarted'>;
  readonly runWithScopeRollback: <T>(
    scope: ChatScopeKey,
    operation: (
      repository: ChatStateV2Repository,
      pinned: PinnedChatScopeKey,
    ) => Promise<T>,
  ) => Promise<T>;
}

function validateRollbackId(value: string, label: string): void {
  try {
    validateId(value, label);
  } catch (error) {
    if (error instanceof IdentifierValidationError) {
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message: error.message,
          retry: { kind: 'never' },
        },
        error,
      );
    }
    throw error;
  }
}

function mapWorkEntryRollbackError(error: unknown): never {
  if (error instanceof CanopyOperationError) throw error;
  if (error instanceof WorkEntryWorkspaceRefusedError) {
    if (error.refusal === 'notWorkEntryWorkspace') {
      throw new CanopyOperationError(
        {
          kind: 'not_found',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: error.message,
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  if (
    error instanceof Error &&
    error.message.startsWith('Work Entry project has been deleted:')
  ) {
    throw new CanopyOperationError(
      {
        kind: 'not_found',
        message: 'Chat project not found',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  throw error;
}

export async function rollbackCoworkSendInDaemon(
  options: DaemonCoworkSendRollbackOptions,
  params: CoworkUnstartedSend,
  context: Pick<CanopyHandlerContext, 'caller'>,
): Promise<void> {
  if (!isDesktopPeerCaller(context.caller)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Only the launching desktop peer may roll back an unstarted Cowork send.',
      retry: { kind: 'never' },
    });
  }
  validateRollbackId(params.workspaceId, 'workspaceId');
  validateRollbackId(params.worktreeId, 'worktreeId');
  validateRollbackId(params.chatId, 'chatId');

  const { workspaceId } = await requireCoworkWorkspaceInDaemon(
    options.folderCheck,
    params.workspaceId,
  );
  const scope: ChatScopeKey = {
    projectId: workspaceId,
    worktreeId: params.worktreeId,
  };

  await options.runWithScopeRollback(scope, async (repository, pinned) => {
    const initial = await repository.getState(
      pinned,
      { chatIds: [params.chatId] },
      { initializeIfMissing: false },
    );
    if (initial.tabsFile.tabs.some((tab) => tab.id === params.chatId)) {
      // The daemon keeps format 4 promotion off (chat-host.ts), so a valid
      // scope below format 4 (`format_pending`) is the ordinary case and
      // rolls back in its own format, as Work Entry capture writes it; only
      // a manifest that can't be read refuses.
      const readOnly = await repository.scopeReadOnlyReason(pinned);
      if (readOnly === 'unreadable') {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.scopeReadOnly',
          message: 'This chat scope is read-only on the daemon.',
          retry: { kind: 'never' },
        });
      }
      await repository.transactWith(
        pinned,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === params.chatId,
          );
          const unsentIds =
            tab?.unacceptedTurnEnds?.[params.userMessageId] === 'failed'
              ? [params.userMessageId]
              : [];
          const ownRowIds = [
            params.userMessageId,
            ...unsentIds.flatMap(unacceptedEndRowIds),
          ];
          const runtime = current.runtimeByChatId[params.chatId];
          if (
            !tab ||
            (runtime?.activeTurn &&
              !(
                runtime.status === 'failed' &&
                unsentIds.includes(runtime.activeTurn.userMessageId)
              )) ||
            tab.messages.some((message) => !ownRowIds.includes(message.id)) ||
            (tab.inputDelivery !== undefined &&
              (!isInputLedger(tab.inputDelivery) ||
                tab.inputDelivery.rows.length > 0))
          )
            return [];
          return [{ type: 'tab.removed', tabId: params.chatId }];
        },
        {
          source: 'migration',
          mutationId: randomUUID(),
          chatIds: [params.chatId],
          allowDuringScopeDeletion: true,
        },
      );
    }

    if (params.entryCreatedAt !== undefined) {
      try {
        await options.workEntries.removeIfUnstarted(
          workspaceId,
          params.worktreeId,
          params.entryCreatedAt,
          {
            isEmpty: async () => {
              const state = await repository.getState(
                pinned,
                { chatIds: [] },
                { initializeIfMissing: false },
              );
              return (
                state.tabsFile.tabs.length === 0 &&
                state.archivesFile.archived.length === 0
              );
            },
          },
        );
      } catch (error) {
        mapWorkEntryRollbackError(error);
      }
    }
  });
}
