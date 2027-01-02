import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';
import type { ChatTab, WorktreeChatState } from './types';
import { undeliveredMessage } from './stale-session-message';
import { worktreeKey } from './utils';
import { activeChatSelection } from './active-chat-selection';
import { canDiscoverAntigravityDefault } from './defaults';
import {
  chatTabHasConversationContent,
  usesStampedChatDefault,
} from './tab-utils';

export interface ActiveStaleSessionContext {
  sel: WorktreeSelection;
  key: string;
  sourceTab: ChatTab;
  staleSession: NonNullable<ChatTab['staleSessionDetected']> | null;
}

export function getActiveStaleSessionContext(
  state: ChatState,
): ActiveStaleSessionContext | null {
  const sel = activeChatSelection(state);
  if (!sel) {
    return null;
  }

  const key = worktreeKey(sel);
  const wc = state.worktreeChats[key];
  if (!wc) {
    return null;
  }

  const sourceTab = wc.tabs.find((tab) => tab.id === wc.activeTabId);
  if (!sourceTab) {
    return null;
  }
  const staleSession = undeliveredMessage(sourceTab);
  if (staleSession === null && sourceTab.readOnly !== true) {
    return null;
  }

  return { sel, key, sourceTab, staleSession };
}

export function updateActiveTabInWorktree(
  state: ChatState,
  key: string,
  updateTab: (tab: ChatTab) => ChatTab,
): Partial<ChatState> {
  const wc = state.worktreeChats[key];
  if (!wc) return state;

  const updatedTabs = wc.tabs.map((tab) =>
    tab.id === wc.activeTabId ? updateTab(tab) : tab,
  );
  return {
    worktreeChats: {
      ...state.worktreeChats,
      [key]: { ...wc, tabs: updatedTabs },
    },
  };
}

export interface ActiveWorktreeChatContext {
  selection: WorktreeSelection;
  key: string;
  worktreeChat: WorktreeChatState;
  chatId: string;
  activeTab: ChatTab | undefined;
}

export function getActiveWorktreeChatContext(
  state: ChatState,
): ActiveWorktreeChatContext | null {
  const selection = activeChatSelection(state);
  if (!selection) return null;

  const key = worktreeKey(selection);
  const worktreeChat = state.worktreeChats[key];
  if (!worktreeChat) return null;

  const chatId = worktreeChat.activeTabId;
  const activeTab = worktreeChat.tabs.find((tab) => tab.id === chatId);

  return { selection, key, worktreeChat, chatId, activeTab };
}

export function getWorktreeChatContext(
  state: ChatState,
  target?: { projectId: string; worktreeId: string; chatId: string },
): ActiveWorktreeChatContext | null {
  if (!target) {
    return getActiveWorktreeChatContext(state);
  }
  const selection = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
  };
  const key = worktreeKey(selection);
  const worktreeChat = state.worktreeChats[key];
  if (!worktreeChat) return null;
  const activeTab = worktreeChat.tabs.find((tab) => tab.id === target.chatId);
  return {
    selection,
    key,
    worktreeChat,
    chatId: target.chatId,
    activeTab,
  };
}

export function canRetryChatAntigravityDefault(
  state: ChatState,
  target?: { projectId: string; worktreeId: string; chatId: string },
): boolean {
  const context = getWorktreeChatContext(state, target);
  const tab = context?.activeTab;
  return Boolean(
    context &&
    tab &&
    tab.kind !== 'file' &&
    !tab.readOnly &&
    tab.status === 'idle' &&
    !chatTabHasConversationContent(tab) &&
    usesStampedChatDefault(tab) &&
    canDiscoverAntigravityDefault(
      context.selection.projectId,
      state.modelDefaults,
    ),
  );
}

export function updateCapturedChatTab(
  state: ChatState,
  context: ActiveWorktreeChatContext,
  updater: (tab: ChatTab) => ChatTab,
): Partial<ChatState> {
  const currentWc = state.worktreeChats[context.key];
  if (!currentWc) return {};

  const updatedTabs = currentWc.tabs.map((tab) =>
    tab.id === context.chatId ? updater(tab) : tab,
  );
  const updated: WorktreeChatState = {
    ...currentWc,
    tabs: updatedTabs,
  };

  return {
    worktreeChats: {
      ...state.worktreeChats,
      [context.key]: updated,
    },
  };
}

export type SendMessageTabResolution =
  | { kind: 'existing'; chatId: string; tab: ChatTab; shouldSwitchTab: boolean }
  | { kind: 'create' }
  | { kind: 'abort' };

export function resolveSendMessageTargetTab(
  wc: WorktreeChatState,
  target: { chatId: string } | undefined,
): SendMessageTabResolution {
  const chatId = target ? target.chatId : wc.activeTabId;
  const tab = wc.tabs.find((t) => t.id === chatId);

  if (target) {
    if (!tab || tab.kind === 'file' || tab.readOnly) {
      return { kind: 'abort' };
    }
    return { kind: 'existing', chatId, tab, shouldSwitchTab: false };
  }

  if (tab && tab.kind !== 'file') {
    return { kind: 'existing', chatId, tab, shouldSwitchTab: false };
  }

  const fallbackTab = wc.tabs.find(
    (candidate) => candidate.kind !== 'file' && candidate.readOnly !== true,
  );
  if (fallbackTab) {
    return {
      kind: 'existing',
      chatId: fallbackTab.id,
      tab: fallbackTab,
      shouldSwitchTab: wc.activeTabId !== fallbackTab.id,
    };
  }

  return { kind: 'create' };
}
