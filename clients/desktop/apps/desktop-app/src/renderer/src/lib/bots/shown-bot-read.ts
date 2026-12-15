/**
 * The seen Bot chat is read (CAN-9868, `bot-chat-seen.ts`). The window state
 * reads it when it changes (`syncWindowState`); this hook also reads it when
 * the selection, the page's being on screen or the report changes, and when its
 * chat slice loads or a hydration brings an unread later. A chat left unread
 * there would count every later reply as already unread and raise no alert
 * for it (CAN-8640). In the main renderer it clears the mirror in memory, so
 * a Bot row's unread dot drops at once (CAN-8950).
 */
import { useEffect } from 'react';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  seenBotChat,
  setBotRendererShownEntrySource,
  type SeenBotChat,
} from '@/lib/bots/bot-chat-seen';
import { markSeenBotChatRead } from '@/stores/appAdvisorStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { readShownCustomBotId } from '@/lib/bots/bot-workspace';

/** The reported Bot and entry as one string, so a report re-renders only on them. */
function readShownWorkEntry(slice: unknown): string {
  if (typeof slice !== 'object' || slice === null) return '';
  const entry: unknown = Reflect.get(slice, 'shownWorkEntryId');
  return `${readShownCustomBotId(slice) ?? ''}/${typeof entry === 'string' ? entry : ''}`;
}

// The Bot renderer's selection, read when a decision is made.
setBotRendererShownEntrySource(() => {
  const { scopedWorkspaceId, activeWorkEntryId } =
    useStandaloneChatStore.getState();
  return scopedWorkspaceId !== null &&
    activeWorkEntryId !== null &&
    isBotProjectId(scopedWorkspaceId)
    ? { projectId: scopedWorkspaceId, worktreeId: activeWorkEntryId }
    : null;
});

/** The seen Bot chat, re-rendering when any input of the rule changes. */
function useSeenBotChat(): SeenBotChat | null {
  // Subscribed for their changes; the rule reads them itself.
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
  // A hydration that lands after the slice exists can still bring an unread.
  const anyUnread = useChatSidebarStore(
    (state) =>
      key !== null &&
      (state.worktrees[key]?.tabs.some((tab) => tab.unread === true) ?? false),
  );
  useEffect(() => {
    if (key !== null) markSeenBotChatRead();
  }, [key, loaded, anyUnread]);
}
