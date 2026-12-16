/**
 * A Bot's Conversations on the desktop Bot page (CAN-10248): the shared
 * Conversations button, New chat and the panel beside the page, over this
 * window's read-only mirror of the Bot's chats.
 *
 * A Bot's conversations are its Primary chat, the chats a person added
 * beside it in its Bot-level Primary scope, and its Work Entries: chats a
 * person started, Tasks a Bot started, and, for the Orchestrator, each
 * messaging channel's conversations entry.
 * Every one opens through the same open requests as before (`openDocked`),
 * which main checks against the Bot's own workspace: the Primary through the
 * Bot alone, a chat by its ID, a Task by its entry. Nothing here creates,
 * renames, reads or archives a chat on its own; New chat asks the Bot page
 * for a new Work Entry, as its New chat always has, and never replaces the
 * Primary. Unread and waiting states come from the same mirror the Bot's
 * sidebar row reads.
 */
import { useEffect, useMemo, type JSX, type ReactNode } from 'react';
import { useShallow } from 'zustand/shallow';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  BOT_PRIMARY_CONVERSATION_KEY,
  BotConversationsPanel,
  type BotConversation,
} from '@canopy/ui-app/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  OrchestratorConversationActions,
  useAppAdvisorSidebarEntries,
} from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { chatAwaitsQuestion } from '@/lib/bots/question-waiting';
import { trackBotScopes } from '@/lib/bots/bot-chats-tracked';
import { chatTabLabelFor } from '@/lib/panels/tab-display';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  setBotConversationsOpen,
  useBotConversationsStore,
} from '@/stores/botConversationsStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import type { ChatTab } from '@/stores/chat/types';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

export const BOT_CONVERSATIONS_TEST_ID = 'bot-conversations';

const WORKING = 1;
const UNREAD = 2;
const WAITING = 4;

const ENTRY_KEY_PREFIX = 'entry-';
const CHAT_KEY_PREFIX = 'chat-';

function entryKey(entryId: string): string {
  return `${ENTRY_KEY_PREFIX}${entryId}`;
}

function chatKey(chatId: string): string {
  return `${CHAT_KEY_PREFIX}${chatId}`;
}

/**
 * Each of a Bot's loaded conversations' live state, as bit flags by
 * conversation key: a Task's across its chats, and each chat in the
 * Bot-level Primary scope on its own, the Primary under its own key. Read
 * from the sidebar's mirror, which streamed content never republishes.
 */
function conversationStates(
  worktrees: ChatSidebarState['worktrees'],
  waiting: ReadonlySet<string>,
  projectId: string,
  primaryChatId: string | null,
): Record<string, number> {
  const prefix = `${projectId}/`;
  const states: Record<string, number> = {};
  for (const key in worktrees) {
    if (!key.startsWith(prefix)) continue;
    const worktreeId = key.slice(prefix.length);
    const home = worktreeId === BOT_PRIMARY_SCOPE_ID;
    for (const tab of worktrees[key]?.tabs ?? []) {
      let bits = 0;
      if (tab.status === 'streaming') bits |= WORKING;
      if (tab.unread === true) bits |= UNREAD;
      if (waiting.has(tab.id)) bits |= WAITING;
      const conversation = home
        ? tab.id === primaryChatId
          ? BOT_PRIMARY_CONVERSATION_KEY
          : chatKey(tab.id)
        : entryKey(worktreeId);
      states[conversation] = (states[conversation] ?? 0) | bits;
    }
  }
  return states;
}

/**
 * The Bot's chats that wait on the person (CAN-9517), as comma-joined chat
 * IDs in store order so the selector compares by value. Like the sidebar's
 * `customBotsWaiting`, it reads the frame-batched chat store, the one store
 * that carries a turn's open pauses, and skips every other Bot's or
 * project's scope by its key.
 */
function waitingChats(
  state: ReturnType<typeof useChatStore.getState>,
  projectId: string,
): string {
  const prefix = `${projectId}/`;
  const waiting: string[] = [];
  for (const key in state.worktreeChats) {
    if (!key.startsWith(prefix)) continue;
    for (const tab of state.worktreeChats[key]?.tabs ?? []) {
      if (chatAwaitsQuestion(state.runtimeByChatId[tab.id]))
        waiting.push(tab.id);
    }
  }
  return waiting.join(',');
}

const NO_STATES: Record<string, number> = {};
const NO_TABS: readonly string[] = [];

function useConversationStates(
  projectId: string,
  primaryChatId: string | null,
  enabled: boolean,
): Record<string, number> {
  const waiting = useChatStore((state) =>
    enabled ? waitingChats(state, projectId) : '',
  );
  const waitingSet = useMemo(
    () => new Set(waiting === '' ? [] : waiting.split(',')),
    [waiting],
  );
  return useChatSidebarStore(
    useShallow((state) =>
      enabled
        ? conversationStates(
            state.worktrees,
            waitingSet,
            projectId,
            primaryChatId,
          )
        : NO_STATES,
    ),
  );
}

/**
 * The chats a person added beside the Primary, the Primary itself left out:
 * their IDs and their labels, each a string list the selector compares by
 * value.
 */
function useBesidePrimaryChats(
  projectId: string,
  enabled: boolean,
): readonly {
  readonly id: string;
  readonly title: string;
}[] {
  const key = `${projectId}/${BOT_PRIMARY_SCOPE_ID}`;
  const besideTabs = (
    state: ReturnType<typeof useChatStore.getState>,
  ): readonly ChatTab[] =>
    (state.worktreeChats[key]?.tabs ?? []).filter(
      (tab) => tab.kind !== 'file' && tab.role !== 'primary',
    );
  const ids = useChatStore(
    useShallow((state) =>
      enabled ? besideTabs(state).map((tab) => tab.id) : NO_TABS,
    ),
  );
  const titles = useChatStore(
    useShallow((state) =>
      enabled
        ? besideTabs(state).map((tab) =>
            chatTabLabelFor(state.worktreeChats, tab),
          )
        : NO_TABS,
    ),
  );
  return useMemo(
    () => ids.map((id, index) => ({ id, title: titles[index] ?? '' })),
    [ids, titles],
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

const SHOWN_ENTRY = 'entry:';
const SHOWN_CHAT = 'chat:';

/** A chat or Task the Bot page reported it shows. */
type ShownConversation =
  | { readonly kind: 'entry'; readonly id: string }
  | { readonly kind: 'chat'; readonly id: string };

/**
 * The conversation the Bot page shows, as its page last reported it: a Task
 * by its entry; in the Primary scope, the Orchestrator's chat by its ID. A
 * custom Bot's page reports no chat, so which chat of its Primary scope
 * shows is not known here. As one string, so the selector compares by value.
 */
function useShownConversation(botId: BotId): ShownConversation | null {
  const shown = useCurrentUiStateStore((state): string => {
    const slice: unknown = state.slices['appAdvisor.window'];
    if (typeof slice !== 'object' || slice === null) return '';
    const entry: unknown = Reflect.get(slice, 'shownWorkEntryId');
    if (typeof entry !== 'string' || entry === '') return '';
    if (entry !== BOT_PRIMARY_SCOPE_ID) return `${SHOWN_ENTRY}${entry}`;
    if (botId !== APP_ADVISOR_BOT_ID) return '';
    const chatId: unknown = Reflect.get(slice, 'activeChatId');
    return typeof chatId === 'string' && chatId !== ''
      ? `${SHOWN_CHAT}${chatId}`
      : '';
  });
  return useMemo((): ShownConversation | null => {
    if (shown.startsWith(SHOWN_ENTRY))
      return { kind: 'entry', id: shown.slice(SHOWN_ENTRY.length) };
    if (shown.startsWith(SHOWN_CHAT))
      return { kind: 'chat', id: shown.slice(SHOWN_CHAT.length) };
    return null;
  }, [shown]);
}

/** The shown conversation's key among the Bot's conversations. */
function shownConversationKey(
  shown: ShownConversation | null,
  primaryChatId: string | null,
): string | null {
  if (shown === null) return null;
  if (shown.kind === 'entry') return entryKey(shown.id);
  return shown.id === primaryChatId
    ? BOT_PRIMARY_CONVERSATION_KEY
    : chatKey(shown.id);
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

/** A Bot's conversations, with what the Bot page shows. */
export interface BotConversationsModel {
  readonly conversations: readonly BotConversation[];
  readonly entries: readonly CoworkWorkEntryMeta[];
  readonly shownKey: string | null;
}

const NO_CONVERSATIONS: BotConversationsModel = {
  conversations: [],
  entries: [],
  shownKey: null,
};

/**
 * The shown Bot's conversations, the one list the Bot page reads for both
 * its Conversations button's count and its panel: the Primary, the chats
 * beside it, and its listed Work Entries, each with its live state.
 * `pollEntries` re-lists the Work Entries every moment while the panel
 * shows; otherwise they are listed when the Bot's chats change, as the
 * sidebar's rows were. No Bot, no conversations.
 */
export function useBotConversationsModel(
  bot: BotRecord | null,
  pollEntries: boolean,
): BotConversationsModel {
  const enabled = bot !== null;
  const botId = bot?.botId ?? APP_ADVISOR_BOT_ID;
  const primaryChatId = bot?.primaryChatId ?? null;
  const projectId = projectIdForBotId(botId);
  // A custom Bot's Primary scope is not tracked otherwise, and an idle one
  // unloads, so it is read again whenever it is gone. The read writes
  // nothing.
  const primaryScope = `${projectId}/${BOT_PRIMARY_SCOPE_ID}`;
  const primaryScopeLoaded = useChatStore(
    (state) => !enabled || primaryScope in state.worktreeChats,
  );
  useEffect(() => {
    if (enabled && !primaryScopeLoaded) trackBotScopes([primaryScope]);
  }, [enabled, primaryScope, primaryScopeLoaded]);
  // Only the open panel polls; otherwise the list follows the Bot's chats.
  const entries = useAppAdvisorSidebarEntries(
    pollEntries,
    botId,
    enabled,
    false,
  );
  const besidePrimary = useBesidePrimaryChats(projectId, enabled);
  const states = useConversationStates(projectId, primaryChatId, enabled);
  const shown = useShownConversation(botId);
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
          states[BOT_PRIMARY_CONVERSATION_KEY] ?? 0,
        ),
      );
    for (const chat of besidePrimary) {
      const key = chatKey(chat.id);
      list.push(
        withState(
          { key, source: { kind: 'chat' }, title: chat.title },
          states[key] ?? 0,
        ),
      );
    }
    for (const entry of entries) {
      const key = entryKey(entry.id);
      // A chat the mirror hasn't loaded yet keeps its saved unread state.
      const savedUnread =
        states[key] === undefined && (entry.unreadChats?.length ?? 0) > 0
          ? UNREAD
          : 0;
      list.push(
        withState(
          { key, source: entrySource(entry), title: entry.title },
          (states[key] ?? 0) |
            savedUnread |
            (entry.hasActiveChat === true ? WORKING : 0),
        ),
      );
    }
    return list;
  }, [besidePrimary, entries, primaryChatId, states]);
  const shownKey = shownConversationKey(shown, primaryChatId);
  return useMemo(
    (): BotConversationsModel =>
      enabled ? { conversations, entries, shownKey } : NO_CONVERSATIONS,
    [conversations, enabled, entries, shownKey],
  );
}

/** Opens one of the shown Bot's conversations on the docked Bot page. */
function openConversation(
  botId: BotId,
  conversation: BotConversation,
  chatId: string | null,
): void {
  const store = useAppAdvisorStore.getState();
  const orchestrator = botId === APP_ADVISOR_BOT_ID;
  if (conversation.source.kind === 'primary') {
    // The Bot alone opens on its Primary chat, as its row does.
    store.openDocked({ botId });
    return;
  }
  if (chatId !== null) {
    store.openDocked(orchestrator ? { chatId } : { botId, chatId });
    return;
  }
  const workEntryId = conversation.key.slice(ENTRY_KEY_PREFIX.length);
  store.openDocked(orchestrator ? { workEntryId } : { botId, workEntryId });
}

/** Starts a new chat with the shown Bot, beside its Primary. */
export function startBotNewChat(botId: BotId): void {
  useAppAdvisorStore
    .getState()
    .openDocked(
      botId === APP_ADVISOR_BOT_ID
        ? { newWorkEntry: true }
        : { botId, newWorkEntry: true },
    );
}

export interface DesktopBotConversationsPanelProps {
  readonly botId: BotId;
  readonly botName: string;
  readonly botGlyph: ReactNode;
  /** `useBotConversationsModel` of this Bot. */
  readonly model: BotConversationsModel;
}

/** The shown Bot's Conversations, beside its page while open. */
export function DesktopBotConversationsPanel({
  botId,
  botName,
  botGlyph,
  model,
}: DesktopBotConversationsPanelProps): JSX.Element {
  const { conversations, entries, shownKey } = model;
  const migrate = useBotConversationsStore((state) => state.migrate);
  const entriesById = useMemo(
    () => new Map(entries.map((entry) => [entryKey(entry.id), entry])),
    [entries],
  );
  const close = (): void => setBotConversationsOpen(false);
  return (
    <BotConversationsPanel
      botName={botName}
      botGlyph={botGlyph}
      conversations={conversations}
      shownKey={shownKey}
      onOpen={(conversation): void => {
        close();
        openConversation(
          botId,
          conversation,
          conversation.key.startsWith(CHAT_KEY_PREFIX)
            ? conversation.key.slice(CHAT_KEY_PREFIX.length)
            : null,
        );
      }}
      onClose={close}
      testIdPrefix={BOT_CONVERSATIONS_TEST_ID}
      {...(botId === APP_ADVISOR_BOT_ID
        ? {
            // The Orchestrator's Tasks keep the Archive and Migrate into a
            // Bot they had under its sidebar row (CAN-9018, CAN-9556).
            renderRowEnd: (conversation: BotConversation): ReactNode => {
              const entry = entriesById.get(conversation.key);
              return entry === undefined ? null : (
                <OrchestratorConversationActions
                  entry={entry}
                  onMigrate={migrate}
                  testIdPrefix={BOT_CONVERSATIONS_TEST_ID}
                />
              );
            },
          }
        : {})}
    />
  );
}
