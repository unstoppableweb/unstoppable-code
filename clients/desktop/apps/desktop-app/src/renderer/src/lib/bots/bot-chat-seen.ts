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
  BOT_PRIMARY_SCOPE_ID,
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

/**
 * The chat on screen in the seen Bot's Primary scope (CAN-10248): the Bot
 * renderer's own active tab, passed in, or in the main renderer the chat the
 * Bot page last reported, which only the Orchestrator's page reports. Null
 * when it is not known, so nothing there is read on a guess.
 */
export function seenPrimaryScopeChatId(
  activeTabId: string | null | undefined,
): string | null {
  if (__chatStoreSurface === 'app-advisor') return activeTabId ?? null;
  const slice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  if (typeof slice !== 'object' || slice === null) return null;
  const chatId: unknown = Reflect.get(slice, 'activeChatId');
  return typeof chatId === 'string' && chatId !== '' ? chatId : null;
}

// The Bot whose page is moving onto a chat of its Primary scope in this
// renderer (CAN-10248): until that chat's tab is the active one, it is the
// chat on screen. A move names its chat, or none for the tab the scope opens
// on (CAN-10887). The newest move owns it, so an earlier move that ends later
// never clears it.
let scopeLanding: {
  readonly projectId: string;
  readonly chatId: string | null;
  readonly token: number;
} | null = null;
let scopeLandingToken = 0;

/**
 * Bot renderer: the page starts moving onto a chat of this Bot's Primary
 * scope, the tab the scope opens on when `chatId` is null. Returns the end of
 * that move, which clears it only while it is still the newest.
 */
export function beginBotScopeLanding(
  projectId: string,
  chatId: string | null = null,
): () => void {
  scopeLandingToken += 1;
  const token = scopeLandingToken;
  scopeLanding = { projectId, chatId, token };
  return (): void => {
    if (scopeLanding?.token === token) scopeLanding = null;
  };
}

/**
 * The chat the page is moving onto in this Bot project's Primary scope, or
 * undefined when it is not moving there (or that scope isn't loaded).
 */
export function botScopeLandingChatId(
  projectId: string,
  scope: SeenBotChatScope | undefined,
): string | undefined {
  if (scopeLanding?.projectId !== projectId) return undefined;
  return (
    scopeLanding.chatId ??
    (scope === undefined ? undefined : primaryScopeOpeningTabId(scope)) ??
    undefined
  );
}

/**
 * The chat tab a Bot's Bot-level Primary scope opens on (CAN-10887): the tab
 * it last showed, kept with its tabs, or its Primary when that tab is gone.
 * Null when it has neither.
 */
export function primaryScopeOpeningTabId(
  scope: SeenBotChatScope,
): string | null {
  return (
    scope.tabs.find((tab) => tab.id === scope.activeTabId)?.id ??
    scope.tabs.find((tab) => tab.role === 'primary')?.id ??
    null
  );
}

/** The tabs of the Work Entry a chat is in, as the chat store holds them. */
export interface SeenBotChatScope {
  readonly activeTabId?: string | null;
  readonly tabs: readonly { readonly id: string; readonly role?: 'primary' }[];
}

/**
 * Whether this Bot chat is seen right now. In a Bot's Primary scope only the
 * chat on screen is seen, so a reply in a chat beside the Primary stays
 * unread while the Primary shows (CAN-10248); while the page moves onto one
 * of its chats, that chat is the one on screen.
 */
export function isBotChatSeen(
  projectId: string,
  worktreeId: string,
  chat?: {
    readonly chatId: string;
    readonly scope: SeenBotChatScope | undefined;
  },
): boolean {
  const seen = seenBotChat();
  if (
    seen === null ||
    seen.projectId !== projectId ||
    seen.worktreeId !== worktreeId
  )
    return false;
  if (worktreeId !== BOT_PRIMARY_SCOPE_ID || chat === undefined) return true;
  // Not landing, or landing on a Primary tab that isn't loaded yet: the tab
  // the scope shows.
  const shown =
    botScopeLandingChatId(projectId, chat.scope) ??
    seenPrimaryScopeChatId(chat.scope?.activeTabId);
  if (shown !== null) return shown === chat.chatId;
  // Not known in the Bot renderer (its scope not loaded yet): nothing in it
  // is on screen yet. Not known in the main window's mirror (a custom Bot's
  // page reports no chat): the scope as a whole, as before, while the Bot
  // renderer, which knows its own tab, owns the canonical read and unread
  // state the mirror follows.
  return __chatStoreSurface !== 'app-advisor';
}
