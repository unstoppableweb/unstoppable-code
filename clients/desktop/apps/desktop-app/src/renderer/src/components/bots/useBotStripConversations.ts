/**
 * The docked Bot page's conversations, in the Bot window (bot conversation
 * tabs): the Bot this window's page shows, its Primary chat, the chats a
 * person added beside it in its Primary scope, and its Work Entries (chats a
 * person started, Tasks a Bot started and messaging channel conversations),
 * each with its live state, read from this window's own stores. Opening one
 * selects that real chat or entry; nothing here creates, renames, reads or
 * archives a conversation.
 */
import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BOT_PRIMARY_CONVERSATION_KEY,
  type BotConversation,
} from '@canopy/ui-app/bots';
import { toRecencyMs } from '@canopy/ui-app/sidebar';
import { isListedAppAdvisorEntry } from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { useActivePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import { chatAwaitsQuestion } from '@/lib/bots/question-waiting';
import { chatTabLabelFor } from '@/lib/panels/tab-display';
import { isChatTabBusy, isChatTabTurnActive } from '@/stores/chat/close-guard';
import { useChatStore } from '@/stores/chatStore';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';
import { placeActiveStandaloneChatInGroup } from '@/lib/panels/startChatInGroup';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  useDelegationActivityStore,
  type DelegationActivityState,
} from '@/stores/delegationActivityStore';
import {
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
} from '@/stores/liveBackgroundTaskStore';
import type { ChatTab } from '@/stores/chat/types';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  NO_OPEN_BOT_CONVERSATIONS,
  closeBotConversation,
  useBotOpenConversationsStore,
} from '@/stores/botOpenConversationsStore';

export const BOT_CONVERSATIONS_TEST_ID = 'bot-conversations';

/**
 * How many docked Bot pages this window shows (one at most), for the window's
 * keyboard chords, which run outside the Bots snapshot provider and can't
 * read the shown Bot themselves.
 */
let shownStrips = 0;

/** Whether this window shows a docked Bot page, whose strip lists its conversations. */
export function isBotConversationStripShown(): boolean {
  return shownStrips > 0;
}

/**
 * Records, while `shown` holds, that the docked page shows a Bot. The page
 * records it, not the strip, which isn't drawn while its group is collapsed.
 */
export function useBotConversationStripShown(shown: boolean): void {
  useEffect(() => {
    if (!shown) return undefined;
    shownStrips += 1;
    return (): void => {
      shownStrips = Math.max(0, shownStrips - 1);
    };
  }, [shown]);
}

/**
 * Whether a Bot conversation can't close now, by the rule every chat tab
 * follows: a turn, queued input, a plan exit, delegates or background work.
 */
export function isBotConversationBusy(
  projectId: string,
  chatId: string,
  // A render passes the store states it subscribes to; an action reads
  // them live.
  live: {
    readonly delegationState: DelegationActivityState;
    readonly liveTaskState: Pick<LiveBackgroundTaskState, 'byChat'>;
  } = {
    delegationState: useDelegationActivityStore.getState(),
    liveTaskState: useLiveBackgroundTaskStore.getState(),
  },
  // The chat's Work Entry when known: one lookup instead of a scan.
  entryId?: string,
): boolean {
  const { worktreeChats } = useChatStore.getState();
  if (entryId !== undefined) {
    const tab = worktreeChats[`${projectId}/${entryId}`]?.tabs.find(
      (item) => item.id === chatId,
    );
    return (
      tab !== undefined &&
      isChatTabBusy(
        tab,
        projectId,
        entryId,
        live.delegationState,
        live.liveTaskState,
      )
    );
  }
  const prefix = `${projectId}/`;
  for (const key in worktreeChats) {
    if (!key.startsWith(prefix)) continue;
    const tab = worktreeChats[key]?.tabs.find((item) => item.id === chatId);
    if (tab !== undefined)
      return isChatTabBusy(
        tab,
        projectId,
        key.slice(prefix.length),
        live.delegationState,
        live.liveTaskState,
      );
  }
  return false;
}

const WORKING = 1;
const UNREAD = 2;
const WAITING = 4;
/**
 * A turn holds the chat: streaming, queued input or a plan exit. Never
 * decoded: it only changes a chat's signature, so the strip re-reads
 * whether a stand-in can close.
 */
const HELD = 8;

const ENTRY_KEY_PREFIX = 'entry-';
const CHAT_KEY_PREFIX = 'chat-';

export function entryKey(entryId: string): string {
  return `${ENTRY_KEY_PREFIX}${entryId}`;
}

/**
 * The chats of a Work Entry whose tabs sit in a group other than the chat
 * group, joined by U+0001: the strip leaves them out, as they draw there.
 */
export function chatsPlacedElsewhere(
  layouts: ReturnType<typeof usePanelLayoutStore.getState>['layouts'],
  projectId: string,
  entryId: string,
): string {
  const ids: string[] = [];
  const layout = layouts[makeWorktreePanelKey(projectId, entryId)];
  for (const group of layout?.viewModel.groups ?? []) {
    if (group.groupId === DEFAULT_CHAT_GROUP_ID) continue;
    for (const tab of group.tabs) {
      const chatId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
      if (chatId !== undefined) ids.push(chatId);
    }
  }
  return ids.join('\u0001');
}

function chatsPlacedElsewhereSet(
  projectId: string,
  entryId: string | null,
): ReadonlySet<string> {
  const joined =
    entryId === null
      ? ''
      : chatsPlacedElsewhere(
          usePanelLayoutStore.getState().layouts,
          projectId,
          entryId,
        );
  return new Set(joined === '' ? [] : joined.split('\u0001'));
}

/** The chat of a list row keyed by its chat, or `null` for an entry's row. */
export function chatIdOfConversationKey(key: string): string | null {
  return key.startsWith(CHAT_KEY_PREFIX)
    ? key.slice(CHAT_KEY_PREFIX.length)
    : null;
}

function chatKey(chatId: string): string {
  return `${CHAT_KEY_PREFIX}${chatId}`;
}

type ChatStoreState = ReturnType<typeof useChatStore.getState>;

function tabBits(state: ChatStoreState, tab: ChatTab): number {
  let bits = 0;
  if (tab.status === 'streaming') bits |= WORKING;
  if (isChatTabTurnActive(tab)) bits |= HELD;
  if (tab.unread === true) bits |= UNREAD;
  if (chatAwaitsQuestion(state.runtimeByChatId[tab.id])) bits |= WAITING;
  return bits;
}

const NO_TABS: readonly string[] = [];

/** A chat's last message, else its creation, in epoch ms; the list's order. */
function tabActivityMs(tab: ChatTab): number | undefined {
  return (
    tab.transcript?.lastMessageAt ??
    tab.messages[tab.messages.length - 1]?.timestamp ??
    toRecencyMs(tab.createdAt)
  );
}

/** An entry's last message, else its creation, in epoch ms. */
function entryActivityMs(entry: CoworkWorkEntryMeta): number | undefined {
  return toRecencyMs(entry.lastMessageAt) ?? toRecencyMs(entry.createdAt);
}

interface ListedChat {
  readonly id: string;
  readonly title: string;
  readonly lastActivityAt: number | undefined;
}

/**
 * One chat as `id\u0001activity\u0001title`, for selectors that compare
 * by value. Neither the ID nor the number carries U+0001; the title is
 * everything after the second.
 */
function encodeListedChat(state: ChatStoreState, tab: ChatTab): string {
  return `${tab.id}\u0001${tabActivityMs(tab) ?? ''}\u0001${chatTabLabelFor(state.worktreeChats, tab)}`;
}

function decodeListedChat(item: string, from = 0): ListedChat {
  const first = item.indexOf('\u0001', from);
  const second = item.indexOf('\u0001', first + 1);
  const activity = item.slice(first + 1, second);
  return {
    id: item.slice(from, first),
    title: item.slice(second + 1),
    lastActivityAt: activity === '' ? undefined : Number(activity),
  };
}

function besidePrimaryTabs(
  state: ChatStoreState,
  key: string,
): readonly ChatTab[] {
  return (state.worktreeChats[key]?.tabs ?? []).filter(
    (tab) => tab.kind !== 'file' && tab.role !== 'primary',
  );
}

/**
 * The chats beside the Primary, the Primary itself left out, with their
 * labels and last activity, through one selector compared by value.
 */
function useBesidePrimaryChats(
  projectId: string,
  enabled: boolean,
): readonly ListedChat[] {
  const key = `${projectId}/${BOT_PRIMARY_SCOPE_ID}`;
  const joined = useChatStore(
    useShallow((state) =>
      enabled
        ? besidePrimaryTabs(state, key).map((tab) =>
            encodeListedChat(state, tab),
          )
        : NO_TABS,
    ),
  );
  return useMemo(() => joined.map((item) => decodeListedChat(item)), [joined]);
}

const NO_THREADS: readonly string[] = [];

const NO_WORK_ENTRIES: readonly CoworkWorkEntryMeta[] = [];

/**
 * The loaded chats of the Bot's messaging channel entries that hold more
 * than one, as `entryId\u0001` and a listed chat, compared by value.
 */
function useChannelThreads(
  projectId: string,
  entries: readonly CoworkWorkEntryMeta[],
): ReadonlyMap<string, readonly ListedChat[]> {
  const channelEntryIds = useMemo(
    () =>
      entries
        .filter(
          (entry) =>
            entry.messagingChannel !== undefined && entry.chatCount > 1,
        )
        .map((entry) => entry.id),
    [entries],
  );
  const joined = useChatStore(
    useShallow((state) =>
      channelEntryIds.length === 0
        ? NO_THREADS
        : channelEntryIds.flatMap((entryId) =>
            (state.worktreeChats[`${projectId}/${entryId}`]?.tabs ?? [])
              .filter((tab) => tab.kind !== 'file')
              .map((tab) => `${entryId}\u0001${encodeListedChat(state, tab)}`),
          ),
    ),
  );
  return useMemo(() => {
    const threads = new Map<string, ListedChat[]>();
    for (const item of joined) {
      // A title may hold anything; only the fields before it can't.
      const at = item.indexOf('\u0001');
      const entryId = item.slice(0, at);
      const list = threads.get(entryId) ?? [];
      list.push(decodeListedChat(item, at + 1));
      threads.set(entryId, list);
    }
    return threads;
  }, [joined]);
}

/** Channel entries whose read is under way, so a repeated ⌄ open waits. */
const threadReadsInFlight = new Set<string>();

/**
 * Reads the chats of the Bot's messaging channel entries this window hasn't
 * loaded, so the list can show each thread. A read as a prefetch does: it
 * writes nothing, makes no starter chat, and marks nothing read.
 */
export function loadBotChannelThreads(
  projectId: string,
  entries: readonly CoworkWorkEntryMeta[],
): void {
  const chats = useChatStore.getState();
  for (const entry of entries) {
    if (entry.messagingChannel === undefined || entry.chatCount <= 1) continue;
    const key = `${projectId}/${entry.id}`;
    if (key in chats.worktreeChats || threadReadsInFlight.has(key)) continue;
    threadReadsInFlight.add(key);
    void chats
      .hydrateChatScopeRevisioned(projectId, entry.id, { speculative: true })
      .finally(() => {
        threadReadsInFlight.delete(key);
      });
  }
}

function stateBits(state: BotChatState | undefined): number {
  if (state === undefined) return 0;
  return (
    (state.working ? WORKING : 0) |
    (state.unread ? UNREAD : 0) |
    (state.waiting ? WAITING : 0)
  );
}

function withState(
  conversation: BotConversation,
  bits: number,
): BotConversation {
  return {
    ...conversation,
    working: (bits & WORKING) !== 0,
    hasUnread: (bits & UNREAD) !== 0,
    needsAttention: (bits & WAITING) !== 0,
  };
}

/**
 * Where a Work Entry came from: a messaging channel's conversations, a Task
 * a Bot started (it names its creator, BOTS-21), or a chat a person started.
 */
function entrySource(entry: CoworkWorkEntryMeta): BotConversation['source'] {
  if (entry.messagingChannel !== undefined)
    return { kind: 'channel', channel: entry.messagingChannel };
  return entry.createdBy === undefined ? { kind: 'chat' } : { kind: 'task' };
}

/** The shown Bot's conversations, with the one the page shows. */
export interface BotStripConversations {
  readonly bot: BotRecord;
  readonly projectId: string;
  /** Every Work Entry this window lists for the Bot, listed or not. */
  readonly workEntries: readonly CoworkWorkEntryMeta[];
  /** The Work Entry and chat the page shows. */
  readonly shownEntryId: string | null;
  readonly shownChatId: string | null;
  /** Each loaded chat's state, by chat ID. */
  readonly chatStates: ReadonlyMap<string, BotChatState>;
  readonly conversations: readonly BotConversation[];
  readonly entries: readonly CoworkWorkEntryMeta[];
  readonly shownKey: string | null;
}

/**
 * The Bot this window's page shows and its conversations, each with its live
 * state; `null` while it shows none (Bots off, or the Orchestrator without a
 * Primary chat), and then the strip is the plain tab bar.
 */
export function useBotStripConversations(): BotStripConversations | null {
  const bot = useActivePrimaryPresentationBot();
  const enabled = bot !== null;
  const botId = bot?.botId ?? APP_ADVISOR_BOT_ID;
  const primaryChatId = bot?.primaryChatId ?? null;
  const projectId = projectIdForBotId(botId);
  // Only this Bot's entries: while the window switches Bots the store can
  // still hold the last one's, which would prune this Bot's open tabs.
  const workEntries = useStandaloneChatStore((s) =>
    s.activeChatProjectId === projectId ? s.workEntries : NO_WORK_ENTRIES,
  );
  const entries = useMemo(
    () =>
      enabled
        ? workEntries.filter(
            (entry) =>
              entry.id !== BOT_PRIMARY_SCOPE_ID &&
              isListedAppAdvisorEntry(entry),
          )
        : [],
    [enabled, workEntries],
  );
  const besidePrimary = useBesidePrimaryChats(projectId, enabled);
  const channelThreads = useChannelThreads(projectId, entries);
  const chatStates = useBotChatStates(projectId, enabled);
  // Each conversation's state, from the one per-chat read of the Bot's
  // project: a Work Entry's across its chats, and each chat in the Primary
  // scope on its own, the Primary under its own key.
  const states = useMemo(() => {
    const byConversation = new Map<string, number>();
    for (const [chatId, state] of chatStates) {
      const conversation =
        state.entryId !== BOT_PRIMARY_SCOPE_ID
          ? entryKey(state.entryId)
          : chatId === primaryChatId
            ? BOT_PRIMARY_CONVERSATION_KEY
            : chatKey(chatId);
      byConversation.set(
        conversation,
        (byConversation.get(conversation) ?? 0) | stateBits(state),
      );
    }
    return byConversation;
  }, [chatStates, primaryChatId]);
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  const activeChatId = useChatStore((state) =>
    activeWorkEntryId === null
      ? null
      : (state.worktreeChats[`${projectId}/${activeWorkEntryId}`]
          ?.activeTabId ?? null),
  );
  const conversations = useMemo((): BotConversation[] => {
    const list: BotConversation[] = [];
    if (primaryChatId !== null)
      list.push(
        withState(
          {
            key: BOT_PRIMARY_CONVERSATION_KEY,
            source: { kind: 'primary' },
            title: '',
          },
          states.get(BOT_PRIMARY_CONVERSATION_KEY) ?? 0,
        ),
      );
    for (const chat of besidePrimary) {
      const key = chatKey(chat.id);
      list.push(
        withState(
          {
            key,
            source: { kind: 'chat' },
            title: chat.title,
            ...(chat.lastActivityAt === undefined
              ? {}
              : { lastActivityAt: chat.lastActivityAt }),
          },
          states.get(key) ?? 0,
        ),
      );
    }
    for (const entry of entries) {
      const pinned = entry.pinned === true ? { pinned: true } : {};
      // A messaging channel's threads are each their own row once loaded,
      // pinned with their channel.
      const threads = channelThreads.get(entry.id);
      if (threads !== undefined && threads.length > 0) {
        for (const thread of threads)
          list.push(
            withState(
              {
                key: chatKey(thread.id),
                source: entrySource(entry),
                title: thread.title,
                ...pinned,
                ...(thread.lastActivityAt === undefined
                  ? {}
                  : { lastActivityAt: thread.lastActivityAt }),
              },
              stateBits(chatStates.get(thread.id)),
            ),
          );
        continue;
      }
      const key = entryKey(entry.id);
      const loaded = states.get(key);
      // An entry this window hasn't loaded keeps its saved state.
      const saved =
        loaded === undefined
          ? ((entry.unreadChats?.length ?? 0) > 0 ? UNREAD : 0) |
            (entry.hasActiveChat === true ? WORKING : 0)
          : 0;
      const source = entrySource(entry);
      const entryActivity = entryActivityMs(entry);
      list.push(
        withState(
          {
            key,
            source,
            title: entry.title,
            ...pinned,
            ...(entryActivity === undefined
              ? {}
              : { lastActivityAt: entryActivity }),
            ...(source.kind === 'task' && entry.chatCount > 1
              ? { chatCount: entry.chatCount }
              : {}),
          },
          (loaded ?? 0) | saved,
        ),
      );
    }
    return list;
  }, [
    besidePrimary,
    channelThreads,
    chatStates,
    entries,
    primaryChatId,
    states,
  ]);
  // A shown channel thread with a row of its own is the current row.
  const shownThread =
    activeWorkEntryId !== null &&
    activeChatId !== null &&
    (channelThreads
      .get(activeWorkEntryId)
      ?.some((thread) => thread.id === activeChatId) ??
      false);
  const shownKey =
    activeWorkEntryId === null
      ? null
      : shownThread && activeChatId !== null
        ? chatKey(activeChatId)
        : activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID
          ? entryKey(activeWorkEntryId)
          : activeChatId === null
            ? null
            : activeChatId === primaryChatId
              ? BOT_PRIMARY_CONVERSATION_KEY
              : chatKey(activeChatId);
  return useMemo(
    (): BotStripConversations | null =>
      bot === null
        ? null
        : {
            bot,
            projectId,
            workEntries,
            shownEntryId: activeWorkEntryId,
            shownChatId: activeChatId,
            chatStates,
            conversations,
            entries,
            shownKey,
          },
    [
      bot,
      projectId,
      workEntries,
      activeWorkEntryId,
      activeChatId,
      chatStates,
      conversations,
      entries,
      shownKey,
    ],
  );
}

/** Shows one of the shown Bot's conversations on this page. */
export function openBotConversation(
  bot: BotRecord,
  conversation: BotConversation,
): void {
  const standalone = useStandaloneChatStore.getState();
  if (conversation.source.kind === 'primary') {
    if (bot.primaryChatId !== null)
      void standalone.selectChat(bot.primaryChatId);
    return;
  }
  if (conversation.key.startsWith(CHAT_KEY_PREFIX)) {
    void standalone.selectChat(conversation.key.slice(CHAT_KEY_PREFIX.length));
    return;
  }
  if (conversation.key.startsWith(ENTRY_KEY_PREFIX))
    void standalone.selectWorkEntry(
      conversation.key.slice(ENTRY_KEY_PREFIX.length),
    );
}

/**
 * A new chat beside the Bot's Primary chat, whichever conversation shows:
 * the Primary scope is shown first, then a chat starts there.
 */
export async function startBotChatBesidePrimary(): Promise<boolean> {
  const standalone = useStandaloneChatStore.getState();
  if (standalone.activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID) {
    const shown = await standalone.selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
    if (!shown) return false;
  }
  const projectId = useStandaloneChatStore.getState().activeChatProjectId;
  await useStandaloneChatStore.getState().startNewChat();
  // It shows as a strip tab, whichever group had focus: only while the page
  // still shows this Bot's Primary scope, where the chat started.
  const after = useStandaloneChatStore.getState();
  if (
    after.activeChatProjectId !== projectId ||
    after.activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID
  )
    return false;
  placeActiveStandaloneChatInGroup(
    `${projectId}/${BOT_PRIMARY_SCOPE_ID}`,
    DEFAULT_CHAT_GROUP_ID,
  );
  return true;
}

// ---------------------------------------------------------------------------
// Conversation tabs (bot conversation tabs, part B)

/** A conversation's chat state, by chat ID, for its tab's glyph. */
export interface BotChatState {
  readonly entryId: string;
  readonly working: boolean;
  readonly unread: boolean;
  readonly waiting: boolean;
}

/**
 * Every loaded chat of the Bot's, as `entryId\u0001chatId\u0001bits`
 * records joined by `\u0002`, so the selector compares by value and a
 * streamed token never re-renders the strip. A scratch benchmark measured
 * 2 to 7 µs per chat-store update with 40 to 200 loaded worktrees.
 */
function chatStates(state: ChatStoreState, projectId: string): string {
  const prefix = `${projectId}/`;
  const parts: string[] = [];
  for (const key in state.worktreeChats) {
    if (!key.startsWith(prefix)) continue;
    const entryId = key.slice(prefix.length);
    for (const tab of state.worktreeChats[key]?.tabs ?? []) {
      if (tab.kind === 'file') continue;
      parts.push(`${entryId}\u0001${tab.id}\u0001${tabBits(state, tab)}`);
    }
  }
  return parts.join('\u0002');
}

/** Each loaded chat's state of the Bot's project, by chat ID. */
function useBotChatStates(
  projectId: string,
  enabled: boolean,
): ReadonlyMap<string, BotChatState> {
  const joined = useChatStore((state) =>
    enabled ? chatStates(state, projectId) : '',
  );
  return useMemo(() => {
    const states = new Map<string, BotChatState>();
    if (joined === '') return states;
    for (const record of joined.split('\u0002')) {
      const [entryId = '', chatId = '', rawBits = '0'] = record.split('\u0001');
      if (chatId === '') continue;
      const bits = Number(rawBits);
      states.set(chatId, {
        entryId,
        working: (bits & WORKING) !== 0,
        unread: (bits & UNREAD) !== 0,
        waiting: (bits & WAITING) !== 0,
      });
    }
    return states;
  }, [joined]);
}

const STAND_IN_PANEL_PREFIX = 'bot-conversation:';

/**
 * The tab of a conversation whose Work Entry the page doesn't show: no
 * panel of the layout, only a tab that shows that chat when picked.
 */
export function botConversationStandInTab(
  entryId: string,
  chatId: string,
  title: string,
): PanelTabModel {
  return {
    panelId: `${STAND_IN_PANEL_PREFIX}${entryId}:${chatId}`,
    kind: 'chat',
    title,
    instance: { botConversation: '1', entryId, chatId },
  };
}

/** A stand-in tab's chat, or null for any other tab. */
export function botConversationStandIn(
  tab: PanelTabModel,
): { readonly entryId: string; readonly chatId: string } | null {
  const instance = tab.instance;
  if (instance?.botConversation !== '1') return null;
  const entryId = instance.entryId;
  const chatId = instance.chatId;
  return entryId === undefined || chatId === undefined
    ? null
    : { entryId, chatId };
}

/** The chat a strip tab shows: a chat panel's, or a stand-in's. */
export function botConversationTabChatId(tab: PanelTabModel): string | null {
  if (tab.kind !== 'chat') return null;
  return botConversationStandIn(tab)?.chatId ?? tab.instance?.chatTabId ?? null;
}

/** The Primary chat of a Bot's project, as its Primary scope records it. */
function primaryChatIdOf(projectId: string): string | null {
  const scope =
    useChatStore.getState().worktreeChats[
      `${projectId}/${BOT_PRIMARY_SCOPE_ID}`
    ];
  return scope?.tabs.find((tab) => tab.role === 'primary')?.id ?? null;
}

/**
 * Takes a conversation's tab off a Bot page's strip, never archiving
 * anything: the conversation stays in the ⌄ list. A shown conversation
 * first gives way to the tab on its left, so the page never shows a
 * conversation with no tab. The Primary chat has no Close.
 */
export async function closeBotConversationTab(
  projectId: string,
  chatId: string,
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  const primaryChatId = primaryChatIdOf(projectId);
  if (chatId === primaryChatId || isBotConversationBusy(projectId, chatId))
    return;
  const chats = useChatStore.getState();
  const waiting = chatAwaitsQuestion(chats.runtimeByChatId[chatId]);
  const standalone = useStandaloneChatStore.getState();
  const shownEntryId = standalone.activeWorkEntryId;
  const shownChatId =
    shownEntryId === null
      ? null
      : (chats.worktreeChats[`${projectId}/${shownEntryId}`]?.activeTabId ??
        null);
  if (shownChatId === chatId) {
    const open =
      useBotOpenConversationsStore.getState().byBot[botId] ??
      NO_OPEN_BOT_CONVERSATIONS;
    // The strip's drawn order: the open conversations, less those of the
    // shown entry drawn in another group, then the shown one if not yet open.
    const elsewhere = chatsPlacedElsewhereSet(projectId, shownEntryId);
    const order = open
      .filter(
        (item) =>
          item.chatId !== primaryChatId &&
          !(item.entryId === shownEntryId && elsewhere.has(item.chatId)),
      )
      .map((item) => item.chatId);
    if (!order.includes(chatId)) order.push(chatId);
    const index = order.indexOf(chatId);
    const left = index > 0 ? order[index - 1] : primaryChatId;
    const shownLeft =
      left !== undefined && left !== null
        ? await standalone.selectChat(left)
        : await standalone.selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
    // Keep the tab while its chat is still the one on screen.
    if (!shownLeft) return;
  }
  closeBotConversation(botId, chatId, waiting);
}

/**
 * Whether the strip draws only the Primary chat: no other open conversation,
 * and no file or browser tab in the chat group of the shown entry.
 */
export function botStripShowsOnlyPrimary(
  projectId: string,
  entryId: string,
): boolean {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  const primaryChatId = primaryChatIdOf(projectId);
  const open =
    useBotOpenConversationsStore.getState().byBot[botId] ??
    NO_OPEN_BOT_CONVERSATIONS;
  if (open.some((item) => item.chatId !== primaryChatId)) return false;
  const chatGroup = usePanelLayoutStore
    .getState()
    .layouts[
      makeWorktreePanelKey(projectId, entryId)
    ]?.viewModel.groups.find((group) => group.groupId === DEFAULT_CHAT_GROUP_ID);
  return (chatGroup?.tabs ?? []).every((tab) => tab.kind === 'chat');
}

/**
 * Takes several conversations off the strip, one after another: those not
 * shown first, then the shown one, so it lands on a tab that stays. Never
 * archives; the Primary and busy chats keep their tabs.
 */
export async function closeBotConversationTabs(
  projectId: string,
  chatIds: readonly string[],
): Promise<void> {
  const standalone = useStandaloneChatStore.getState();
  const shownEntryId = standalone.activeWorkEntryId;
  const shownChatId =
    shownEntryId === null
      ? null
      : (useChatStore.getState().worktreeChats[`${projectId}/${shownEntryId}`]
          ?.activeTabId ?? null);
  const ordered = [
    ...chatIds.filter((chatId) => chatId !== shownChatId),
    ...chatIds.filter((chatId) => chatId === shownChatId),
  ];
  for (const chatId of ordered)
    await closeBotConversationTab(projectId, chatId);
}

/** Takes every conversation but the Primary and busy chats off the strip. */
export async function closeAllBotConversationTabs(
  projectId: string,
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  const open =
    useBotOpenConversationsStore.getState().byBot[botId] ??
    NO_OPEN_BOT_CONVERSATIONS;
  // Only the tabs the strip draws: a chat of the shown entry in another
  // group isn't one of them.
  const shownEntryId = useStandaloneChatStore.getState().activeWorkEntryId;
  const elsewhere = chatsPlacedElsewhereSet(projectId, shownEntryId);
  await closeBotConversationTabs(
    projectId,
    open
      .filter(
        (item) =>
          !(item.entryId === shownEntryId && elsewhere.has(item.chatId)),
      )
      .map((item) => item.chatId),
  );
}
