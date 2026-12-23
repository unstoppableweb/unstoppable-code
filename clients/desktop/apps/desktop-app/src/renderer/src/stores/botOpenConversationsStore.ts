import { create } from 'zustand';

/**
 * One conversation open as a tab on the docked Bot page (bot conversation
 * tabs): its chat and the Work Entry that holds it (`BOT_PRIMARY_SCOPE_ID`
 * for the chats in the Bot's Primary scope).
 */
export interface OpenBotConversation {
  readonly entryId: string;
  readonly chatId: string;
  /** Its last known title, for while its entry isn't loaded. */
  readonly title: string;
}

interface BotOpenConversationsState {
  /**
   * Each Bot's open conversations in the order they were opened. The
   * Primary chat is never listed: it is always the first tab.
   */
  readonly byBot: Readonly<Record<string, readonly OpenBotConversation[]>>;
  /**
   * The chats whose tab the person closed while they waited on the person,
   * by Bot. Such a chat doesn't come back on its own until its wait ends and
   * a new one starts.
   */
  readonly closedWhileWaiting: Readonly<Record<string, readonly string[]>>;
}

/**
 * The docked Bot page's open conversations, in the Bot window only and in
 * memory only: a restart starts again from the Primary chat, the shown
 * conversation and what needs the person.
 */
export const useBotOpenConversationsStore = create<BotOpenConversationsState>(
  () => ({ byBot: {}, closedWhileWaiting: {} }),
);

/** No open conversations, one shared empty list for selectors. */
export const NO_OPEN_BOT_CONVERSATIONS: readonly OpenBotConversation[] = [];
const NONE = NO_OPEN_BOT_CONVERSATIONS;
const NO_IDS: readonly string[] = [];

function setOpen(botId: string, next: readonly OpenBotConversation[]): void {
  useBotOpenConversationsStore.setState((state) => ({
    byBot: { ...state.byBot, [botId]: next },
  }));
}

function setClosedWhileWaiting(botId: string, next: readonly string[]): void {
  useBotOpenConversationsStore.setState((state) => ({
    closedWhileWaiting: { ...state.closedWhileWaiting, [botId]: next },
  }));
}

/**
 * Adds a conversation at the end, or keeps its place and takes its newer
 * title when it is open already.
 */
export function openBotConversation(
  botId: string,
  conversation: OpenBotConversation,
): void {
  const open = useBotOpenConversationsStore.getState().byBot[botId] ?? NONE;
  const index = open.findIndex((item) => item.chatId === conversation.chatId);
  if (index === -1) {
    setOpen(botId, [...open, conversation]);
    return;
  }
  const current = open[index];
  if (
    current === undefined ||
    (current.entryId === conversation.entryId &&
      current.title === conversation.title)
  )
    return;
  setOpen(
    botId,
    open.map((item, at) => (at === index ? conversation : item)),
  );
}

/**
 * Takes a conversation's tab off the strip. A chat closed while it waits on
 * the person stays closed until that wait ends.
 */
export function closeBotConversation(
  botId: string,
  chatId: string,
  waiting: boolean,
): void {
  const state = useBotOpenConversationsStore.getState();
  const open = state.byBot[botId] ?? NONE;
  if (open.some((item) => item.chatId === chatId))
    setOpen(
      botId,
      open.filter((item) => item.chatId !== chatId),
    );
  const closed = state.closedWhileWaiting[botId] ?? NO_IDS;
  if (waiting && !closed.includes(chatId))
    setClosedWhileWaiting(botId, [...closed, chatId]);
}

/**
 * The Bot's chats that wait on the person now: each one not open, and not
 * closed during this same wait, opens at the end. A chat that no longer
 * waits is forgotten as closed-while-waiting.
 */
export function noteBotConversationsWaiting(
  botId: string,
  waiting: readonly OpenBotConversation[],
): void {
  const state = useBotOpenConversationsStore.getState();
  const closed = state.closedWhileWaiting[botId] ?? NO_IDS;
  const waitingIds = new Set(waiting.map((item) => item.chatId));
  const stillClosed = closed.filter((chatId) => waitingIds.has(chatId));
  if (stillClosed.length !== closed.length)
    setClosedWhileWaiting(botId, stillClosed);
  const open = state.byBot[botId] ?? NONE;
  const added = waiting.filter(
    (item) =>
      !stillClosed.includes(item.chatId) &&
      !open.some((openItem) => openItem.chatId === item.chatId),
  );
  if (added.length > 0) setOpen(botId, [...open, ...added]);
}

/** Drops the open conversations whose chat no longer exists. */
export function pruneBotConversations(
  botId: string,
  exists: (conversation: OpenBotConversation) => boolean,
): void {
  const open = useBotOpenConversationsStore.getState().byBot[botId] ?? NONE;
  const kept = open.filter(exists);
  if (kept.length !== open.length) setOpen(botId, kept);
}
