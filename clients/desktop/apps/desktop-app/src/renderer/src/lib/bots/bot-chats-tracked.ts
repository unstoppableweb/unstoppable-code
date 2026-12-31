/**
 * Main renderer: keeps the canonical chat state of a Bot chat that may wait
 * on the person in this window, so the Bot's row can show it waiting there,
 * the Orchestrator's with Bots on or off (CAN-9517, CAN-9963).
 *
 * This window mirrors Bot chats read-only. Their chat events mark a turn
 * working but carry no pauses; a turn's open pause, for a question or an
 * approval card, comes with the canonical chat state, which reaches a window
 * only for the scopes it tracks. The window tracks the Orchestrator Work
 * Entries it listed at load (`hydrateForNavigation`) and, for each custom
 * Bot, its Primary scope and the Tasks left unread (CAN-10355), and releases
 * any once idle and read. So this also tracks a scope
 * while a chat in it works. A turn parked before this window loaded sends no
 * chat event, so main names the Bot scopes in a turn as the window loads
 * (`trackBotScopes`, CAN-9962): a list of what to read, while the dot still
 * comes only from the chat's own turn. The Orchestrator's Primary is also
 * read once as the sidebar mounts, for its unread cue. It reads as a prefetch does, which writes nothing: no starter chat,
 * no auto-archive. Like a listed Work Entry, the scope is marked read when
 * the Bot window takes focus, as in the Bot renderer. A wait keeps its turn
 * working, so idle unload keeps the scope until the turn ends, as for any
 * scope.
 */
import { useEffect } from 'react';
import { useShallow } from 'zustand/shallow';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isReadOnlyAppAdvisorMirrorTarget } from '@/stores/chat/surface';
import { useChatStore } from '@/stores/chatStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';

/** The `<projectId>/<worktreeId>` keys of every Bot's scopes with a chat working. */
function workingBotScopes(worktrees: ChatSidebarState['worktrees']): string[] {
  const scopes: string[] = [];
  for (const key in worktrees) {
    if (!isBotProjectId(key.slice(0, key.indexOf('/')))) continue;
    if (worktrees[key]?.tabs.some((tab) => tab.status === 'streaming')) {
      scopes.push(key);
    }
  }
  return scopes;
}

/**
 * Whether a chat of the Orchestrator's is unread, for its row. Its Primary
 * counts only while the page can show it: the Primary read here would
 * otherwise light the row with Bots off (BOTS-20), where no one can read it.
 */
export function orchestratorHasUnread(
  worktrees: ChatSidebarState['worktrees'],
  primaryShown: boolean,
): boolean {
  const prefix = `${APP_ADVISOR_PROJECT_ID}/`;
  const primaryKey = `${prefix}${BOT_PRIMARY_SCOPE_ID}`;
  for (const key in worktrees) {
    if (!key.startsWith(prefix)) continue;
    if (!primaryShown && key === primaryKey) continue;
    if (worktrees[key]?.tabs.some((tab) => tab.unread === true)) return true;
  }
  return false;
}

/** Starts tracking one Bot scope unless this window has it. */
function trackBotScope(key: string): void {
  const slash = key.indexOf('/');
  const projectId = key.slice(0, slash);
  const worktreeId = key.slice(slash + 1);
  // The Bot renderer writes these chats and loads them itself.
  if (!isReadOnlyAppAdvisorMirrorTarget(projectId, worktreeId)) return;
  const chats = useChatStore.getState();
  const sync = chats.chatStateSync[key];
  // Tracked already: a tracked scope recovers through its own refresh. A
  // first read that failed tracks nothing, so the scope is read again the
  // next time the working scopes change while it works, or when it starts
  // working again, and that turn's question still shows. Nothing retries on
  // its own, so a failing read never loops.
  if (
    sync !== undefined &&
    (sync.phase !== 'refresh_error' || sync.revision !== null)
  ) {
    return;
  }
  void chats.hydrateChatScopeRevisioned(projectId, worktreeId, {
    speculative: true,
  });
}

/** Tracks each `<projectId>/<worktreeId>` Bot scope main or an event named. */
export function trackBotScopes(keys: readonly string[]): void {
  for (const key of keys) trackBotScope(key);
}

/**
 * Tracks the custom Bot scopes that hold a reply left unread, so each Bot's
 * row shows the unread its page's Conversations shows, also after a restart
 * (CAN-10355). The Orchestrator's Work Entries are read as the window loads
 * (`hydrateForNavigation`); a custom Bot's reach this window only from a
 * chat event or a turn, so a Task left unread before a restart had no dot.
 * Its Primary scope, whose chats beside the Primary are no Work Entry, is
 * read too, as the Orchestrator's is. Reading writes nothing, and an unread
 * scope stays loaded until it is read. `projectIds` is comma-joined.
 */
export function useCustomBotsSavedUnreadTracked(projectIds: string): void {
  useEffect(() => {
    if (projectIds === '') return undefined;
    let cancelled = false;
    for (const projectId of projectIds.split(',')) {
      trackBotScope(`${projectId}/${BOT_PRIMARY_SCOPE_ID}`);
      void window.api.workEntries
        .list({ projectId })
        .then((response): void => {
          if (cancelled) return;
          trackBotScopes(
            response.entries
              .filter((entry) => (entry.unreadChats?.length ?? 0) > 0)
              .map((entry) => `${projectId}/${entry.id}`),
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    }
    return (): void => {
      cancelled = true;
    };
  }, [projectIds]);
}

/** Call once per window, from its sidebar, which shows the cue. */
export function useBotChatsTracked(): void {
  const working = useChatSidebarStore(
    useShallow((state) => workingBotScopes(state.worktrees)),
  );
  useEffect(() => {
    trackBotScopes(working);
  }, [working]);
  useEffect(() => {
    trackBotScope(`${APP_ADVISOR_PROJECT_ID}/${BOT_PRIMARY_SCOPE_ID}`);
  }, []);
}
