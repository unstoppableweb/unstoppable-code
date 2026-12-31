import {
  installClaudeModPanePanelSync,
  modPanePanelSeed,
  type ClaudeModPanePanelHost,
  type ClaudeModPanePanelSeed,
  type ClaudeModSurfaceChat,
} from '@canopy/ui-app';
import type { ClaudeModPane } from '@canopy/protocol/extension-ui';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { draftHasContent } from '@/lib/chat-draft-content';
import { composerTurnActivity } from '@/stores/chat/turn-activity';
import type { ChatTab } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import {
  openContentPanel,
  type ContentPanelIntent,
  type ContentPanelOpenResult,
} from './chat-panel-sync';

export { MOD_PANE_PANEL_NAME, modPanePanelInstanceKey } from '@canopy/ui-app';

export function openModPanePanel(
  chat: ClaudeModSurfaceChat,
  pane: Pick<ClaudeModPane, 'id' | 'title'>,
  intent: ContentPanelIntent = { kind: 'auto' },
): Promise<ContentPanelOpenResult> {
  const seed = modPanePanelSeed(chat, pane);
  if (seed === null) return Promise.resolve({ status: 'failed' });
  return openSeed(chat, seed, intent);
}

function openSeed(
  chat: ClaudeModSurfaceChat,
  seed: ClaudeModPanePanelSeed,
  intent: ContentPanelIntent = { kind: 'auto' },
): Promise<ContentPanelOpenResult> {
  return openContentPanel(
    makeWorktreePanelKey(chat.projectId, chat.worktreeId),
    seed,
    { intent, origin: { chatTabId: chat.chatId } },
  );
}

function modalDialogOpen(): boolean {
  const documents = [
    document,
    ...Object.values(usePanelWindowsStore.getState().auxWindows)
      .filter((record) => !record.childWindow.closed)
      .map((record) => record.childWindow.document),
  ];
  return documents.some(
    (owner) =>
      owner.querySelector('[role="dialog"][aria-modal="true"]') !== null,
  );
}

function chatTab(
  state: ReturnType<typeof useChatStore.getState>,
  chat: ClaudeModSurfaceChat,
): ChatTab | undefined {
  return state.worktreeChats[`${chat.projectId}/${chat.worktreeId}`]?.tabs.find(
    (candidate) => candidate.id === chat.chatId,
  );
}

function turnIsIdle(
  state: ReturnType<typeof useChatStore.getState>,
  chat: ClaudeModSurfaceChat,
): boolean {
  const tab = chatTab(state, chat);
  return (
    tab !== undefined &&
    composerTurnActivity(
      tab,
      state.runtimeByChatId[chat.chatId],
      Date.now(),
    ) === 'idle'
  );
}

function whenTurnEnds(
  chat: ClaudeModSurfaceChat,
  onEnd: () => void,
): () => void {
  if (turnIsIdle(useChatStore.getState(), chat)) {
    onEnd();
    return (): void => undefined;
  }
  const unsubscribe = useChatStore.subscribe((state) => {
    if (!turnIsIdle(state, chat)) return;
    unsubscribe();
    onEnd();
  });
  return unsubscribe;
}

function composerIsIdle(chat: ClaudeModSurfaceChat): boolean {
  const state = useChatStore.getState();
  const tab = chatTab(state, chat);
  if (tab === undefined) return false;
  if (!turnIsIdle(state, chat)) return false;
  if (state.composerTextPresent[chat.chatId] === true) return false;
  if ((tab.pendingAttachments?.length ?? 0) > 0) return false;
  const draft = state.tabDrafts[chat.chatId];
  if (draft !== undefined && draftHasContent(draft)) return false;
  return !modalDialogOpen();
}

const desktopHost: ClaudeModPanePanelHost = {
  client: ipcCanopyClient,
  layoutKeyFor: (chat) => makeWorktreePanelKey(chat.projectId, chat.worktreeId),
  chatFor: (ownerKey, chatId) => {
    const separator = ownerKey.indexOf('/');
    return separator === -1
      ? null
      : {
          projectId: ownerKey.slice(0, separator),
          worktreeId: ownerKey.slice(separator + 1),
          chatId,
        };
  },
  openPanel: (chat, seed) => openSeed(chat, seed),
  composerIsIdle,
  whenTurnEnds,
  settlesFocusRequests: true,
  reportError: (error) => {
    reportClientAppError(error);
  },
};

let uninstall: (() => void) | null = null;

export function initModPanePanelSync(): void {
  uninstall ??= installClaudeModPanePanelSync(desktopHost);
}
