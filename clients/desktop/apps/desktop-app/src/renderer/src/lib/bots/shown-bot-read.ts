import { useEffect } from 'react';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  seenBotChat,
  setBotRendererShownEntrySource,
  type SeenBotChat,
} from '@/lib/bots/bot-chat-seen';
import { markSeenBotChatRead } from '@/stores/appAdvisorStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { readShownCustomBotId } from '@/lib/bots/bot-workspace';

function readShownWorkEntry(slice: unknown): string {
  if (typeof slice !== 'object' || slice === null) return '';
  const entry: unknown = Reflect.get(slice, 'shownWorkEntryId');
  return `${readShownCustomBotId(slice) ?? ''}/${typeof entry === 'string' ? entry : ''}`;
}

setBotRendererShownEntrySource(() => {
  const { scopedWorkspaceId, activeWorkEntryId } =
    useStandaloneChatStore.getState();
  return scopedWorkspaceId !== null &&
    activeWorkEntryId !== null &&
    isBotProjectId(scopedWorkspaceId)
    ? { projectId: scopedWorkspaceId, worktreeId: activeWorkEntryId }
    : null;
});

function readReportedChat(slice: unknown): string {
  if (typeof slice !== 'object' || slice === null) return '';
  const chatId: unknown = Reflect.get(slice, 'activeChatId');
  return typeof chatId === 'string' ? chatId : '';
}

function useSeenBotChat(): SeenBotChat | null {
  useNavigationStore((state) => state.appAdvisorOpen);
  useNavigationStore((state) => state.appAdvisorOnScreen);
  useStandaloneChatStore((state) => state.activeWorkEntryId);
  useStandaloneChatStore((state) => state.scopedWorkspaceId);
  useCurrentUiStateStore((state) =>
    readShownWorkEntry(state.slices['appAdvisor.window']),
  );
  return seenBotChat();
}

export function useSeenBotChatRead(): void {
  const seen = useSeenBotChat();
  const key = seen === null ? null : `${seen.projectId}/${seen.worktreeId}`;
  const loaded = useChatSidebarStore((state) =>
    key === null ? false : key in state.worktrees,
  );
  const unreadTabs = useChatSidebarStore((state) =>
    key === null
      ? ''
      : (state.worktrees[key]?.tabs ?? [])
          .filter((tab) => tab.unread === true)
          .map((tab) => tab.id)
          .join(','),
  );
  const shownTab = useChatStore((state) =>
    key === null ? null : (state.worktreeChats[key]?.activeTabId ?? null),
  );
  const reportedChat = useCurrentUiStateStore((state) =>
    readReportedChat(state.slices['appAdvisor.window']),
  );
  useEffect(() => {
    if (key !== null) markSeenBotChatRead();
  }, [key, loaded, unreadTabs, shownTab, reportedChat]);
}
