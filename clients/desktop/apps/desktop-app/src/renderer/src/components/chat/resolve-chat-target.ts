import { useCallback, useContext, useMemo } from 'react';
import {
  chatFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import { useChatStore, type ChatMessage } from '@/stores/chatStore';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';

export interface ResolvedChat {
  target: { projectId: string; worktreeId: string; chatId: string };
  messages: ChatMessage[];
}

export function useChatHere(chatId = ''): {
  target: ResolvedChat['target'] | null;
  press: () => ResolvedChat | null;
} {
  const { projectId, worktreeId } = useContext(
    ChatMarkdownFileTargetContext,
  ) ?? { projectId: '', worktreeId: '' };
  const read = useCallback((): ResolvedChat | null => {
    const tab = useChatStore
      .getState()
      .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
        ({ id }) => id === chatId,
      );
    return tab
      ? { target: { projectId, worktreeId, chatId }, messages: tab.messages }
      : null;
  }, [chatId, projectId, worktreeId]);
  const press = useCallback((): ResolvedChat | null => {
    const found = read();
    if (!found)
      raiseActionFailure(chatFailurePlace({ projectId, worktreeId, chatId }), {
        source: 'chat-not-in-worktree',
        message: "Couldn't find this chat here. Open the chat and try again.",
      });
    return found;
  }, [chatId, projectId, read, worktreeId]);
  return { target: useMemo(() => read()?.target ?? null, [read]), press };
}
