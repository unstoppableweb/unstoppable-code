/**
 * Bot renderer: a focused window has its shown Bot's chats in view, so they
 * are read (CAN-8640). Focus itself reads them (`syncWindowState`); this hook
 * also reads the chats that arrive after the focus: a Bot the window switches
 * to, and a chat slice of the shown Bot that loads later, as a custom Bot's
 * do when its page opens. A chat left unread there would count every later
 * reply as already unread and raise no alert for it.
 */
import { useEffect } from 'react';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import {
  markMirroredCustomBotReadIfFocused,
  markShownBotReadIfFocused,
} from '@/stores/appAdvisorStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';
import { useNavigationStore } from '@/stores/navigationStore';

/**
 * How many chat slices of `botProjectId` this renderer has loaded. Read from
 * the sidebar store's worktree keys, which mirror `worktreeChats` but publish
 * only when a sidebar field changes, not on every streamed chat commit.
 */
function loadedSliceCount(
  worktrees: Readonly<Record<string, unknown>>,
  botProjectId: string,
): number {
  const prefix = `${botProjectId}/`;
  let count = 0;
  for (const key in worktrees) {
    if (key.startsWith(prefix)) count += 1;
  }
  return count;
}

/** Whether any loaded chat slice of `botProjectId` has an unread tab. */
function hasUnreadSlice(
  worktrees: ChatSidebarState['worktrees'],
  botProjectId: string,
): boolean {
  const prefix = `${botProjectId}/`;
  for (const [key, worktree] of Object.entries(worktrees)) {
    if (!key.startsWith(prefix)) continue;
    if (worktree.tabs.some((tab) => tab.unread === true)) return true;
  }
  return false;
}

export function useShownBotReadWhileFocused(): void {
  const shownBot = useActiveBotProjectId();
  const focused = useNavigationStore(
    (state) => state.appAdvisorOpen && state.appAdvisorFocused,
  );
  const loadedSlices = useChatSidebarStore((state) =>
    loadedSliceCount(state.worktrees, shownBot),
  );
  useEffect(() => {
    if (focused) markShownBotReadIfFocused();
  }, [focused, shownBot, loadedSlices]);
}

/**
 * Main renderer: reads the mirror's chats of the custom Bot the Bot renderer
 * shows while that window is focused, when the Bot or its focus changes and
 * when a slice of it loads later, so its sidebar row's unread dot clears as
 * the Orchestrator's does (CAN-8950). `null` while no custom Bot shows.
 */
export function useMirroredShownCustomBotRead(
  botProjectId: string | null,
): void {
  const focused = useNavigationStore(
    (state) => state.appAdvisorOpen && state.appAdvisorFocused,
  );
  const loadedSlices = useChatSidebarStore((state) =>
    botProjectId === null ? 0 : loadedSliceCount(state.worktrees, botProjectId),
  );
  // A hydration that lands after the slice exists can still bring an unread.
  const anyUnread = useChatSidebarStore(
    (state) =>
      botProjectId !== null && hasUnreadSlice(state.worktrees, botProjectId),
  );
  useEffect(() => {
    if (focused && botProjectId !== null) {
      markMirroredCustomBotReadIfFocused(botProjectId);
    }
  }, [focused, botProjectId, loadedSlices, anyUnread]);
}
