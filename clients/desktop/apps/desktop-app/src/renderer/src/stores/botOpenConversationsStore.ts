import { create } from 'zustand';

export interface OpenBotConversation {
  readonly entryId: string;
  readonly chatId: string;
  readonly title: string;
}

interface BotOpenConversationsState {
  readonly byBot: Readonly<Record<string, readonly OpenBotConversation[]>>;
  readonly closedWhileWaiting: Readonly<Record<string, readonly string[]>>;
}

export const useBotOpenConversationsStore = create<BotOpenConversationsState>(
  () => ({ byBot: {}, closedWhileWaiting: {} }),
);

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

export function pruneBotConversations(
  botId: string,
  exists: (conversation: OpenBotConversation) => boolean,
): void {
  const open = useBotOpenConversationsStore.getState().byBot[botId] ?? NONE;
  const kept = open.filter(exists);
  if (kept.length !== open.length) setOpen(botId, kept);
}
