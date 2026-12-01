import type { RemoteControlStandaloneChatEntity } from './remote-control-types';

/**
 * Chats the reader has read on the portal this session, keyed by chat id, each
 * with the `lastMessageAt` it had when it was read (`null` when it had none).
 *
 * These optimistic visual receipts bridge canonical acknowledgement latency.
 * Acknowledgement retries operate independently, against raw desktop state.
 */
export type RemoteControlChatReadReceipts = ReadonlyMap<string, string | null>;

type ReadStateChat = Pick<
  RemoteControlStandaloneChatEntity,
  'localId' | 'hasUnread' | 'hasActiveChat' | 'lastMessageAt'
>;

function localChatIdentity(chat: ReadStateChat): string {
  return chat.localId;
}

/** Whether `receipt` still covers the chat's current output. */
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

/**
 * Brings the receipts up to date with the latest projection.
 *
 * - The chat on screen is read once its turn has finished: an idle chat the
 *   desktop reports unread gets a receipt for its current output. A chat
 *   still running is not read yet, since its reply lands after the reader
 *   may have moved on.
 * - A receipt is dropped once the desktop stops reporting the chat unread,
 *   or the chat is gone, since there is nothing left for it to hide.
 *
 * Returns `receipts` itself when nothing changed, so a caller can store the
 * result without re-rendering.
 */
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

/**
 * Clears `hasUnread` on the chats a receipt still covers: read here, and with
 * no output since. Returns `chats` itself when no receipt applies.
 */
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
