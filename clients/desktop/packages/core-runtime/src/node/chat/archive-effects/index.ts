import type {
  ChatStateCommandPort,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  CoreChatArchiveParamsSchema,
  CoreChatDeleteParamsSchema,
  type CoreChatLifecycleResultSchema,
} from '@canopy/protocol/canopy-core';

export {
  CHAT_CLOSE_LEGACY_REVOCATIONS_FILE,
  CHAT_CLOSE_PENDING_REVOCATIONS_FILE,
  DamagedRevocationJournal,
  readPendingRevocations,
  type DamagedRevocation,
  type PendingRevocation,
  type PendingRevocationsJournal,
} from './secret-revocations';

export interface ChatArchiveTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface CoreChatArchiveEffects {
  archived(
    target: ChatArchiveTarget,
    archive: { archivedAt: string; keepSession: boolean },
  ): Promise<void>;
  restored(
    scope: { projectId: string; worktreeId: string },
    tab: PersistedChatTab,
  ): Promise<void>;
}

export interface ChatArchiveBookkeepingPort {
  recordChatArchived(
    target: ChatArchiveTarget,
    archivedAt: string,
  ): Promise<void> | void;
  cancelArchivedChatDeferredToolsReload(
    target: ChatArchiveTarget,
  ): Promise<void> | void;
  removeArchivedChatDelegateWatchers(
    target: ChatArchiveTarget,
  ): Promise<void> | void;
  recordChatRestored(
    scope: { projectId: string; worktreeId: string },
    tab: PersistedChatTab,
  ): Promise<void> | void;
}

export type ChatArchiveErrorLogger = (message: string, error: unknown) => void;

export interface ChatArchiveEffectPorts {
  loadBookkeeping(): Promise<ChatArchiveBookkeepingPort>;
  logError: ChatArchiveErrorLogger;
}

export function createChatArchiveEffects(
  ports: ChatArchiveEffectPorts,
): CoreChatArchiveEffects {
  const step = async (
    name: string,
    target: { worktreeId: string; chatId: string },
    run: () => Promise<void> | void,
  ): Promise<void> => {
    try {
      await run();
    } catch (error) {
      ports.logError(
        '[core.chat.archive] ' +
          name +
          ' failed for ' +
          target.worktreeId +
          '/' +
          target.chatId +
          ':',
        error,
      );
    }
  };
  return {
    archived: async (target, { archivedAt, keepSession }) => {
      const bookkeeping = await ports.loadBookkeeping();
      await step('Ledger handback', target, () =>
        bookkeeping.recordChatArchived(target, archivedAt),
      );
      if (keepSession) return;
      await step('Deferred-tools reload cancel', target, () =>
        bookkeeping.cancelArchivedChatDeferredToolsReload(target),
      );
      await step('Delegate watcher removal', target, () =>
        bookkeeping.removeArchivedChatDelegateWatchers(target),
      );
    },
    restored: async (scope, tab) => {
      const bookkeeping = await ports.loadBookkeeping();
      await step(
        'Search index restore',
        { worktreeId: scope.worktreeId, chatId: tab.id },
        () => bookkeeping.recordChatRestored(scope, tab),
      );
    },
  };
}

export interface ChatArchiveHostPorts {
  isWorkflowChatScope(projectId: string, worktreeId: string): boolean;
  revokeClosedChatSecrets(scope: ChatArchiveTarget): Promise<void>;
  logError: ChatArchiveErrorLogger;
}

type ChatLifecycleResult = ReturnType<
  typeof CoreChatLifecycleResultSchema.parse
>;
type ArchiveOrDeleteParams =
  | ReturnType<typeof CoreChatArchiveParamsSchema.parse>
  | ReturnType<typeof CoreChatDeleteParamsSchema.parse>;

export interface ChatArchiveCommandAdapter {
  instructions: {
    'core.chat.archive': (params: unknown) => Promise<ChatLifecycleResult>;
    'core.chat.delete': (params: unknown) => Promise<ChatLifecycleResult>;
  };
}

export function withChatArchiveEffects<
  Adapter extends ChatArchiveCommandAdapter,
>(
  adapter: Adapter,
  getPort: () => Pick<ChatStateCommandPort, 'getState'> | null,
  effects: CoreChatArchiveEffects | null,
  host: ChatArchiveHostPorts,
): Adapter {
  if (effects === null) return adapter;

  const runBookkeeping = async (
    parsed: ArchiveOrDeleteParams,
    result: ChatLifecycleResult,
  ): Promise<void> => {
    try {
      if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
        return;
      const { action } = parsed;
      const archived: { chatId: string; keepSession: boolean }[] = [];
      const discarded: string[] = [];
      let restoreId: string | undefined;
      switch (action.type) {
        case 'chat.archive_tab':
          archived.push({
            chatId: action.tabId,
            keepSession: action.keepSession === true,
          });
          break;
        case 'chat.close_tab':
          if (action.mode !== 'discard')
            archived.push({ chatId: action.tabId, keepSession: false });
          else discarded.push(action.tabId);
          break;
        case 'chat.close_tabs':
          for (const target of action.targets) {
            if (target.mode !== 'discard')
              archived.push({ chatId: target.tabId, keepSession: false });
            else discarded.push(target.tabId);
          }
          break;
        case 'chat.restore_archive':
          restoreId = action.targetTabId ?? action.archiveEntryId;
          break;
      }
      if (
        archived.length === 0 &&
        discarded.length === 0 &&
        restoreId === undefined
      )
        return;
      const port = getPort();
      if (!port) return;
      const { projectId, worktreeId } = parsed;
      const workflow = host.isWorkflowChatScope(projectId, worktreeId);
      const snapshot = await port.getState({ projectId, worktreeId });
      const isOpen = (chatId: string): boolean =>
        snapshot.tabsFile.tabs.some((candidate) => candidate.id === chatId);
      if (!workflow) {
        for (const chatId of discarded)
          if (!isOpen(chatId))
            await host.revokeClosedChatSecrets({
              projectId,
              worktreeId,
              chatId,
            });
      }
      for (const { chatId, keepSession } of archived) {
        const entry = snapshot.archives.find(
          (archive) => archive.chatId === chatId,
        );
        if (
          !entry ||
          snapshot.tabsFile.tabs.some((candidate) => candidate.id === chatId)
        )
          continue;
        if (
          result.archivedAt !== undefined &&
          entry.archivedAt !== result.archivedAt
        )
          continue;
        if (!workflow)
          await host.revokeClosedChatSecrets({ projectId, worktreeId, chatId });
        await effects.archived(
          { projectId, worktreeId, chatId },
          {
            archivedAt: entry.archivedAt,
            keepSession: keepSession || result.outcome === 'already_applied',
          },
        );
      }
      if (restoreId !== undefined) {
        const tab =
          snapshot.tabsFile.tabs.find(
            (candidate) => candidate.id === restoreId,
          ) ??
          (result.entityId
            ? snapshot.tabsFile.tabs.find(
                (candidate) => candidate.id === result.entityId,
              )
            : undefined);
        if (tab) await effects.restored({ projectId, worktreeId }, tab);
      }
    } catch (error) {
      host.logError('[core.chat.archive] Archive bookkeeping failed', error);
    }
  };

  const archive = async (params: unknown): Promise<ChatLifecycleResult> => {
    const parsed = CoreChatArchiveParamsSchema.parse(params);
    const result = await adapter.instructions['core.chat.archive'](params);
    await runBookkeeping(parsed, result);
    return result;
  };
  const remove = async (params: unknown): Promise<ChatLifecycleResult> => {
    const parsed = CoreChatDeleteParamsSchema.parse(params);
    const result = await adapter.instructions['core.chat.delete'](params);
    await runBookkeeping(parsed, result);
    return result;
  };
  return {
    ...adapter,
    instructions: {
      ...adapter.instructions,
      'core.chat.archive': archive,
      'core.chat.delete': remove,
    },
  };
}
