/**
 * CAN-9868: the one rule for when a Bot chat is seen. A Work Entry's chat is
 * seen while the Bot page is open, on screen (not in a hidden or minimised
 * window), and that entry is the one selected for the Bot the page shows.
 * Keyboard focus plays no part. A seen reply is not unread; seeing an entry
 * clears it; entries not on screen stay unread.
 *
 * Every input is read when a decision is made, never cached.
 */
import {
  APP_ADVISOR_BOT_ID,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { readShownCustomBotId } from './bot-workspace';
import { __chatStoreSurface } from '@/stores/chat/surface';
import { useNavigationStore } from '@/stores/navigationStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

export interface SeenBotChat {
  readonly projectId: string;
  readonly worktreeId: string;
}

type ShownEntrySource = () => SeenBotChat | null;

// The Bot renderer's selected entry, from its standalone chat store. Set by a
// getter so the chat store need not import that store (a static cycle).
let botRendererShownEntry: ShownEntrySource | null = null;

/** Bot renderer: where to read the selected entry of the Bot it shows. */
export function setBotRendererShownEntrySource(
  source: ShownEntrySource | null,
): void {
  botRendererShownEntry = source;
}

/** The seen Bot chat in this renderer, or `null` when none is. */
export function seenBotChat(): SeenBotChat | null {
  // Main decides on screen: the view drawn, its window shown, not minimised.
  const nav = useNavigationStore.getState();
  if (!nav.appAdvisorOpen || !nav.appAdvisorOnScreen) return null;
  if (__chatStoreSurface === 'app-advisor') {
    // The Bot renderer's own selection.
    const shown = botRendererShownEntry?.() ?? null;
    return shown !== null && isBotProjectId(shown.projectId) ? shown : null;
  }
  // Main renderer mirror: the selection the Bot renderer last reported.
  const slice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  if (typeof slice !== 'object' || slice === null) return null;
  const worktreeId: unknown = Reflect.get(slice, 'shownWorkEntryId');
  if (typeof worktreeId !== 'string' || worktreeId === '') return null;
  // A null `botId` is the Orchestrator (BOTS-09).
  const botId = readShownCustomBotId(slice) ?? APP_ADVISOR_BOT_ID;
  return { projectId: projectIdForBotId(botId), worktreeId };
}

/** Whether this Bot chat is seen right now. */
export function isBotChatSeen(projectId: string, worktreeId: string): boolean {
  const seen = seenBotChat();
  return (
    seen !== null &&
    seen.projectId === projectId &&
    seen.worktreeId === worktreeId
  );
}
