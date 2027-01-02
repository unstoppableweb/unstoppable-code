import { resolveSelectionTargetTabId } from '@/lib/editorSelectionContext';
import { useChatStore } from '@/stores/chatStore';
import type { SendMessageDispatchOptions } from '@/stores/chat/types';

export interface OwningWorktreeScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type OwningWorktreeChatSendOptions = Pick<
  SendMessageDispatchOptions,
  'hiddenContext' | 'initiationSource'
> & {
  readonly onChatChosen?: (chatId: string) => void;
  readonly onDispatchAccepted?: (chatId: string) => void;
};

export const OWNING_CHAT_UNAVAILABLE_MESSAGE =
  "Couldn't find a chat to send to. Start a chat and try again.";

export const OWNING_CHAT_SEND_REJECTED_MESSAGE =
  "Couldn't send to chat. Try again.";

function pickEditableChatId(scope: OwningWorktreeScope): string | null {
  const worktree =
    useChatStore.getState().worktreeChats[
      `${scope.projectId}/${scope.worktreeId}`
    ];
  if (!worktree) {
    return null;
  }
  return resolveSelectionTargetTabId({
    tabs: worktree.tabs,
    activeTabId: worktree.activeTabId,
    lastActiveEditableChatId: worktree.lastActiveEditableChatId,
  });
}

export async function resolveOwningWorktreeChatId(
  scope: OwningWorktreeScope,
): Promise<string | null> {
  const store = useChatStore.getState();
  if (!store.worktreeChats[`${scope.projectId}/${scope.worktreeId}`]) {
    await store.loadTabsForTarget(scope.projectId, scope.worktreeId);
  }
  const existing = pickEditableChatId(scope);
  if (existing) {
    return existing;
  }
  await useChatStore.getState().ensureWorktreeHasChatTab({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  return pickEditableChatId(scope);
}

export async function sendToOwningWorktreeChat(
  scope: OwningWorktreeScope,
  text: string,
  {
    onChatChosen,
    onDispatchAccepted,
    ...dispatchOptions
  }: OwningWorktreeChatSendOptions = {},
): Promise<string> {
  const chatId = await resolveOwningWorktreeChatId(scope);
  if (!chatId) {
    throw new Error(OWNING_CHAT_UNAVAILABLE_MESSAGE);
  }
  const target = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId,
  };
  const store = useChatStore.getState();
  store.switchTab(chatId, {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  try {
    onChatChosen?.(chatId);
  } catch {}
  const dispatch = { rejectedBeforeDispatch: false };
  await store.sendMessage(text, undefined, target, undefined, {
    ...dispatchOptions,
    throwOnDispatchFailure: true,
    ...(onDispatchAccepted
      ? { onDispatchAccepted: (): void => onDispatchAccepted(chatId) }
      : {}),
    onPreDispatchRejected: () => {
      dispatch.rejectedBeforeDispatch = true;
    },
  });
  if (dispatch.rejectedBeforeDispatch) {
    throw new Error(OWNING_CHAT_SEND_REJECTED_MESSAGE);
  }
  return chatId;
}
