import type { RemoteControlStandaloneChatEntity } from './remote-control-types';

export type RemoteControlChatReadReceipts = ReadonlyMap<string, string | null>;

type ReadStateChat = Pick<
  RemoteControlStandaloneChatEntity,
  'localId' | 'hasUnread' | 'hasActiveChat' | 'lastMessageAt'
>;

function localChatIdentity(chat: ReadStateChat): string {
  return chat.localId;
}

function receiptCovers(
  receipt: string | null | undefined,
  chat: ReadStateChat,
): boolean {
  return (
    receipt !== undefined &&
    chat.hasActiveChat !== true &&
    receipt === (chat.lastMessageAt ?? null)
  );
}

export function updateRemoteControlChatReadReceipts<T extends ReadStateChat>(
  receipts: RemoteControlChatReadReceipts,
  chats: readonly T[],
  viewedChatId: string | null,
  identity: (chat: T) => string = localChatIdentity,
): RemoteControlChatReadReceipts {
  let next: Map<string, string | null> | null = null;
  const edit = (): Map<string, string | null> => {
    next ??= new Map(receipts);
    return next;
  };
  const byId = new Map(chats.map((chat) => [identity(chat), chat]));
  for (const chatId of receipts.keys()) {
    if (byId.get(chatId)?.hasUnread !== true) edit().delete(chatId);
  }
  const viewed = viewedChatId === null ? undefined : byId.get(viewedChatId);
  if (viewed && viewed.hasUnread === true && viewed.hasActiveChat !== true) {
    const lastMessageAt = viewed.lastMessageAt ?? null;
    if (receipts.get(identity(viewed)) !== lastMessageAt) {
      edit().set(identity(viewed), lastMessageAt);
    }
  }
  return next ?? receipts;
}

export function applyRemoteControlChatReadReceipts<T extends ReadStateChat>(
  chats: T[],
  receipts: RemoteControlChatReadReceipts,
  identity: (chat: T) => string = localChatIdentity,
): T[] {
  if (receipts.size === 0) return chats;
  let changed = false;
  const next = chats.map((chat) => {
    if (chat.hasUnread !== true) return chat;
    if (!receiptCovers(receipts.get(identity(chat)), chat)) return chat;
    changed = true;
    return { ...chat, hasUnread: false };
  });
  return changed ? next : chats;
}
