import type {
  LocalMemoryChatRef,
  LocalMemoryClient,
  LocalMemoryNotice,
  LocalMemoryScope,
  LocalMemorySyncClient,
} from '@canopy/app-core/local-memory';
import type { MemoryPanelScope } from '@canopy/ui-app/local-memory';
import type {
  ChatSearchCatalogEntry,
  LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { MemoryScopesListResultSchema } from '@canopy/protocol/canopy-core';
import { isRemoteWindow, query, valueOf } from '@/client/relay-call';
import { DESKTOP_LEDGER_NAVIGATOR } from '@/lib/ledger/ledger-navigator';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';

const CHAT_UNAVAILABLE = 'That chat is no longer available.';

function request(scope: LocalMemoryScope): LocalMemoryScopeRequest {
  switch (scope.scope) {
    case 'user':
      return { scope: 'user' };
    case 'workspace':
      return { scope: 'workspace', workspaceId: scope.workspaceId };
    case 'bot':
      return { scope: 'bot', botId: scope.botId };
  }
}

function sameScope(
  left: LocalMemoryScopeRequest,
  right: LocalMemoryScopeRequest,
): boolean {
  if (left.scope !== right.scope) return false;
  switch (left.scope) {
    case 'user':
      return true;
    case 'workspace':
      return (
        right.scope === 'workspace' && left.workspaceId === right.workspaceId
      );
    case 'bot':
      return right.scope === 'bot' && left.botId === right.botId;
  }
}

const CHAT_SOURCES = new Set(['live', 'worktree-archive', 'cowork-archive']);

const CATALOG_CHAT_IDS_PER_REQUEST = 500;

async function catalogChats(
  chatIds: readonly string[],
  linkedPersonalWorkspaceIds: readonly string[],
): Promise<Map<string, ChatSearchCatalogEntry>> {
  const batches: string[][] = [];
  for (
    let start = 0;
    start < chatIds.length;
    start += CATALOG_CHAT_IDS_PER_REQUEST
  )
    batches.push(chatIds.slice(start, start + CATALOG_CHAT_IDS_PER_REQUEST));
  const responses = await Promise.all(
    batches.map((ids) =>
      window.api.chatSearch.catalog({
        chatIds: ids,
        ...(linkedPersonalWorkspaceIds.length > 0
          ? { linkedPersonalWorkspaceIds: [...linkedPersonalWorkspaceIds] }
          : {}),
      }),
    ),
  );
  const chats = new Map<string, ChatSearchCatalogEntry>();
  for (const entry of responses.flatMap((response) => response.entries)) {
    if (!CHAT_SOURCES.has(entry.source)) continue;
    const known = chats.get(entry.chatId);
    if (!known || (known.source !== 'live' && entry.source === 'live'))
      chats.set(entry.chatId, entry);
  }
  return chats;
}

async function withRecordedFailure<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw Object.assign(new Error('Memory sync request failed.'), {
      appError: toAppError(resolveClientAppError(error)),
    });
  }
}

export const desktopMemorySyncClient: LocalMemorySyncClient = {
  state: () => window.api.getMemorySyncState(),
  watch: (onChange) => window.api.onMemorySyncChanged(onChange),
  updateSettings: (patch, accountId) =>
    window.api.updateMemorySyncSettings({ ...patch, accountId }),
  previewMerge: (workspaceId) =>
    window.api.previewMemorySyncMerge(
      workspaceId === undefined ? {} : { workspaceId },
    ),
  applyMerge: (previewId, workspaceId) =>
    window.api.applyMemorySyncMerge(
      workspaceId === undefined ? { previewId } : { previewId, workspaceId },
    ),
  setProjectMemory: (workspaceId, keepOnThisComputer, accountId) =>
    window.api.setMemorySyncProjectMemory({
      workspaceId,
      keepOnThisComputer,
      accountId,
    }),
  readConflict: (path) => window.api.readMemorySyncConflict({ path }),
  settleConflict: (path, action, accountId) =>
    window.api.resolveMemorySyncConflict({ path, action, accountId }),
  history: (before) => window.api.listMemorySyncHistory({ before }),
  restore: (revision, accountId) =>
    withRecordedFailure(
      window.api.restoreMemorySyncRevision({ revision, accountId }),
    ),
  deleteFromCloud: (accountId) =>
    withRecordedFailure(
      window.api.deleteMemorySyncFromCloud({ confirmed: true, accountId }),
    ),
};

export function createIpcLocalMemoryClient(
  linkedPersonalWorkspaceIds: readonly string[] = [],
): LocalMemoryClient {
  return {
    list: (scope) => window.api.listLocalMemoryFiles(request(scope)),
    read: (scope, fileKey) =>
      window.api.readLocalMemoryFile({ ...request(scope), fileKey }),
    updateFile: (scope, update) =>
      window.api.updateLocalMemoryFile({ ...request(scope), ...update }),
    deleteFile: (scope, target) =>
      window.api.deleteLocalMemoryFile({ ...request(scope), ...target }),
    status: (scope) =>
      window.api.getLocalMemoryConsolidationStatus(request(scope)),
    consolidate: (scope) => window.api.consolidateLocalMemory(request(scope)),
    rebuild: (scope, accountId) =>
      window.api.rebuildLocalMemory({
        ...request(scope),
        ...(accountId === undefined ? {} : { accountId }),
      }),
    watch: (scope, onChange) => {
      const watched = request(scope);
      void window.api.watchLocalMemory(watched).catch(() => undefined);
      const unsubscribe = window.api.onLocalMemoryChanged((changed) => {
        if (sameScope(changed, watched)) onChange();
      });
      return (): void => {
        unsubscribe();
        void window.api.unwatchLocalMemory(watched).catch(() => undefined);
      };
    },
    lookupChats: async (
      chatIds,
    ): Promise<ReadonlyMap<string, LocalMemoryChatRef>> => {
      const chats = await catalogChats(chatIds, linkedPersonalWorkspaceIds);
      const found = new Map<string, LocalMemoryChatRef>();
      for (const chatId of chatIds) {
        const entry = chats.get(chatId);
        if (entry && entry.title) found.set(chatId, { title: entry.title });
      }
      return found;
    },
    watchChats: (onChange) => window.api.chatSearch.onUpdated(onChange),
    openChat: async (
      chatId,
    ): Promise<{ ok: true } | { ok: false; message: string }> => {
      const entry = (
        await catalogChats([chatId], linkedPersonalWorkspaceIds)
      ).get(chatId);
      if (!entry) return { ok: false, message: CHAT_UNAVAILABLE };
      const scope = {
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
      };
      const result = await DESKTOP_LEDGER_NAVIGATOR.openSource(scope, {
        kind: 'chat',
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
        chatId,
        archived: entry.source !== 'live',
      });
      return result.ok ? { ok: true } : { ok: false, message: result.message };
    },
    openSettings: () => useNavigationStore.getState().openSettings('memory'),
    openLink: (url): void => {
      void window.api.browser.openLink({ url });
    },
    sync: desktopMemorySyncClient,
    listBotScopes: async () => {
      if (isRemoteWindow()) return [];
      const reply = await query('core.memory.scopes.list', {});
      return MemoryScopesListResultSchema.parse(valueOf(reply)).botIds;
    },
  };
}

export const desktopLocalMemoryClient = createIpcLocalMemoryClient();

export const USER_MEMORY_SCOPE: MemoryPanelScope = {
  scope: { scope: 'user' },
  label: 'Everywhere',
  savedFor: 'Every project',
};

export function notifyLocalMemory(notice: LocalMemoryNotice): void {
  useGitHubStore
    .getState()
    .addToast(
      notice.message,
      notice.tone === 'error' ? 'error' : 'success',
      undefined,
      {
        forceInApp: true,
        suppressOsNotification: true,
        blockMessageFromReplay: true,
        ...(notice.action
          ? {
              action: {
                label: notice.action.label,
                onClick: notice.action.run,
              },
            }
          : {}),
      },
    );
}
