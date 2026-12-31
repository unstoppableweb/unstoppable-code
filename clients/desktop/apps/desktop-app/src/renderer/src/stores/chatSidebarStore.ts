import { createStore, useStore, type StoreApi } from 'zustand';
import type {
  ApprovalRequestEvent,
  WorktreeChatBadgesSummary,
} from '@canopy/desktop-shared/types';
import {
  deriveChatBadgeKeys,
  type ChatBadgeKeys,
  type LiveDelegateChats,
  type LiveProviderTaskChats,
} from '@/components/sidebar/chatBadgeKeys';
import { chatStoreRenderView } from './chatStore';
import { useDelegationActivityStore } from './delegationActivityStore';
import { useLiveBackgroundTaskStore } from './liveBackgroundTaskStore';
import type { ChatState } from './chat/state';
import type {
  ChatTab,
  PendingPlanExit,
  PendingQuestion,
  WorktreeChatState,
} from './chat/types';

export interface ChatSidebarTab {
  readonly id: string;
  readonly title: ChatTab['title'];
  readonly providerType?: ChatTab['providerType'];
  readonly status: ChatTab['status'];
  readonly unread?: ChatTab['unread'];
  readonly pendingPlanExit?: ChatTab['pendingPlanExit'];
}

export interface ChatSidebarWorktree {
  readonly tabs: readonly ChatSidebarTab[];
}

export interface ChatSidebarState {
  readonly worktrees: Readonly<Record<string, ChatSidebarWorktree>>;
  readonly unreadWorktreeKeys: ChatState['unreadWorktreeKeys'];
  readonly pendingQuestions: Readonly<Record<string, PendingQuestion>>;
  readonly badgeKeys: ChatBadgeKeys;
}

type ChatSidebarSource = Pick<
  ChatState,
  | 'worktreeChats'
  | 'unreadWorktreeKeys'
  | 'pendingQuestions'
  | 'pendingPlanExits'
  | 'pendingApprovals'
  | 'persistedWorktreeBadges'
>;

function toSidebarTab(tab: ChatTab): ChatSidebarTab {
  return {
    id: tab.id,
    title: tab.title,
    providerType: tab.providerType,
    status: tab.status,
    unread: tab.unread,
    pendingPlanExit: tab.pendingPlanExit,
  };
}

function sameSidebarTab(left: ChatSidebarTab, right: ChatSidebarTab): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.providerType === right.providerType &&
    left.status === right.status &&
    left.unread === right.unread &&
    left.pendingPlanExit === right.pendingPlanExit
  );
}

function sameBadgeKeys(left: ChatBadgeKeys, right: ChatBadgeKeys): boolean {
  return (
    left.streaming === right.streaming &&
    left.active === right.active &&
    left.awaiting === right.awaiting &&
    left.question === right.question &&
    left.toolApproval === right.toolApproval &&
    left.background === right.background
  );
}

interface ChatSidebarDerivationMemo {
  derived: boolean;
  worktreeChats?: Record<string, WorktreeChatState>;
  sources: WeakMap<WorktreeChatState, ChatSidebarWorktree>;
  pendingPlanExits?: Record<string, PendingPlanExit>;
  pendingQuestions?: Record<string, PendingQuestion>;
  pendingApprovals?: Record<string, ApprovalRequestEvent>;
  persistedWorktreeBadges?: Record<string, WorktreeChatBadgesSummary>;
  liveDelegateChats?: LiveDelegateChats;
  liveProviderTaskChats?: LiveProviderTaskChats;
}

function createChatSidebarDerivationMemo(): ChatSidebarDerivationMemo {
  return { derived: false, sources: new WeakMap() };
}

function deriveWorktree(
  chatState: WorktreeChatState,
  previous: ChatSidebarWorktree | undefined,
): ChatSidebarWorktree {
  let changed = !previous || previous.tabs.length !== chatState.tabs.length;
  const tabs = chatState.tabs.map((tab, index) => {
    const before = previous?.tabs[index];
    const next = toSidebarTab(tab);
    if (before && sameSidebarTab(before, next)) return before;
    changed = true;
    return next;
  });
  return changed || !previous ? { tabs } : previous;
}

function deriveWorktrees(
  worktreeChats: Record<string, WorktreeChatState>,
  previous: Readonly<Record<string, ChatSidebarWorktree>>,
  memo: ChatSidebarDerivationMemo,
): Readonly<Record<string, ChatSidebarWorktree>> {
  const keys = Object.keys(worktreeChats);
  const previousKeys = Object.keys(previous);
  let changed = keys.length !== previousKeys.length;
  const next: Record<string, ChatSidebarWorktree> = {};
  keys.forEach((key, index) => {
    if (previousKeys[index] !== key) changed = true;
    const chatState = worktreeChats[key];
    const before = previous[key];
    let entry = memo.sources.get(chatState);
    if (!entry || (before !== undefined && entry !== before)) {
      entry = deriveWorktree(chatState, before);
      memo.sources.set(chatState, entry);
    }
    if (entry !== before) changed = true;
    next[key] = entry;
  });
  return changed ? next : previous;
}

const EMPTY_BADGE_KEYS: ChatBadgeKeys = {
  streaming: '',
  active: '',
  awaiting: '',
  question: '',
  toolApproval: '',
  background: '',
};

const EMPTY_CHAT_SIDEBAR_STATE: ChatSidebarState = {
  worktrees: {},
  unreadWorktreeKeys: new Set(),
  pendingQuestions: {},
  badgeKeys: EMPTY_BADGE_KEYS,
};

function deriveChatSidebarState(
  source: ChatSidebarSource,
  liveDelegateChats: LiveDelegateChats,
  liveProviderTaskChats: LiveProviderTaskChats,
  previous: ChatSidebarState,
  memo: ChatSidebarDerivationMemo,
): ChatSidebarState {
  const worktrees =
    source.worktreeChats === memo.worktreeChats
      ? previous.worktrees
      : deriveWorktrees(source.worktreeChats, previous.worktrees, memo);
  memo.worktreeChats = source.worktreeChats;

  let badgeKeys = previous.badgeKeys;
  if (
    !memo.derived ||
    worktrees !== previous.worktrees ||
    source.pendingPlanExits !== memo.pendingPlanExits ||
    source.pendingQuestions !== memo.pendingQuestions ||
    source.pendingApprovals !== memo.pendingApprovals ||
    source.persistedWorktreeBadges !== memo.persistedWorktreeBadges ||
    liveDelegateChats !== memo.liveDelegateChats ||
    liveProviderTaskChats !== memo.liveProviderTaskChats
  ) {
    const derived = deriveChatBadgeKeys(
      {
        pendingPlanExits: source.pendingPlanExits,
        pendingQuestions: source.pendingQuestions,
        pendingApprovals: source.pendingApprovals,
        persistedWorktreeBadges: source.persistedWorktreeBadges,
        worktreeChats: worktrees,
      },
      liveDelegateChats,
      liveProviderTaskChats,
    );
    if (!sameBadgeKeys(derived, badgeKeys)) badgeKeys = derived;
  }
  memo.pendingPlanExits = source.pendingPlanExits;
  memo.pendingQuestions = source.pendingQuestions;
  memo.pendingApprovals = source.pendingApprovals;
  memo.persistedWorktreeBadges = source.persistedWorktreeBadges;
  memo.liveDelegateChats = liveDelegateChats;
  memo.liveProviderTaskChats = liveProviderTaskChats;
  memo.derived = true;

  if (
    worktrees === previous.worktrees &&
    badgeKeys === previous.badgeKeys &&
    source.unreadWorktreeKeys === previous.unreadWorktreeKeys &&
    source.pendingQuestions === previous.pendingQuestions
  ) {
    return previous;
  }
  return {
    worktrees,
    unreadWorktreeKeys: source.unreadWorktreeKeys,
    pendingQuestions: source.pendingQuestions,
    badgeKeys,
  };
}

const sidebarStore = createStore<ChatSidebarState>()(
  () => EMPTY_CHAT_SIDEBAR_STATE,
);
let connected = false;

function ensureChatSidebarStoreConnected(): void {
  if (connected) return;
  connected = true;
  const memo = createChatSidebarDerivationMemo();
  let chatState = chatStoreRenderView.getState();
  let liveDelegateChats: LiveDelegateChats =
    useDelegationActivityStore.getState().byChat;
  let liveProviderTaskChats: LiveProviderTaskChats =
    useLiveBackgroundTaskStore.getState().byChat;
  const update = (): void => {
    const previous = sidebarStore.getState();
    const next = deriveChatSidebarState(
      chatState,
      liveDelegateChats,
      liveProviderTaskChats,
      previous,
      memo,
    );
    if (next !== previous) sidebarStore.setState(next, true);
  };
  update();
  chatStoreRenderView.subscribe((state) => {
    chatState = state;
    update();
  });
  useDelegationActivityStore.subscribe((state) => {
    if (state.byChat === liveDelegateChats) return;
    liveDelegateChats = state.byChat;
    update();
  });
  useLiveBackgroundTaskStore.subscribe((state) => {
    if (state.byChat === liveProviderTaskChats) return;
    liveProviderTaskChats = state.byChat;
    update();
  });
}

function useChatSidebarSelector<U>(
  selector: (state: ChatSidebarState) => U,
): U {
  ensureChatSidebarStoreConnected();
  return useStore(sidebarStore, selector);
}

export const useChatSidebarStore: typeof useChatSidebarSelector &
  Pick<StoreApi<ChatSidebarState>, 'getState' | 'subscribe'> = Object.assign(
  useChatSidebarSelector,
  {
    getState(): ChatSidebarState {
      ensureChatSidebarStoreConnected();
      return sidebarStore.getState();
    },
    subscribe(
      listener: (state: ChatSidebarState, previous: ChatSidebarState) => void,
    ): () => void {
      ensureChatSidebarStoreConnected();
      return sidebarStore.subscribe(listener);
    },
  },
);
