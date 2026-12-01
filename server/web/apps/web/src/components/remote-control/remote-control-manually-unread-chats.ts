import type { RemoteControlChatSetUnreadPayload } from '@canopy/protocol/remote-control/shell';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
} from '@canopy/app-state';
import type { RemoteControlChatReadReceipts } from './remote-control-chats-read-receipts';

/**
 * Chats the reader marked unread while viewing them (CAN-4378), by Activity
 * chat key. While the viewed chat is in the set, the Portal neither
 * acknowledges it nor records a read receipt for it, so the mark holds while
 * the reader is still looking at the chat.
 *
 * Only the chat on screen when it was marked is ever added, and any change of
 * the viewed chat or session empties the set: coming back to a marked chat
 * reads it again, and a chat marked while not on screen is never held unread.
 */
export interface RemoteControlManuallyUnreadChats {
  readonly sessionId: string;
  /** The viewed chat key the set belongs to. */
  readonly viewedKey: string | null;
  readonly keys: ReadonlySet<string>;
}

const NO_KEYS: ReadonlySet<string> = new Set();

export function noManuallyUnreadChats(
  sessionId: string,
): RemoteControlManuallyUnreadChats {
  return { sessionId, viewedKey: null, keys: NO_KEYS };
}

/**
 * Follows the viewed chat, emptying the set when it or the session changes.
 * Returns `state` itself when nothing changed, so a caller can store the
 * result during render without re-rendering.
 */
export function followViewedChat(
  state: RemoteControlManuallyUnreadChats,
  sessionId: string,
  viewedKey: string | null,
): RemoteControlManuallyUnreadChats {
  if (state.sessionId === sessionId && state.viewedKey === viewedKey) {
    return state;
  }
  return { sessionId, viewedKey, keys: NO_KEYS };
}

/**
 * Records a "Mark as unread" or "Mark as read" from the chat tab menu. Only a
 * mark on the viewed chat changes the set; a mark on any other chat is left
 * to the desktop's next snapshot.
 */
export function recordChatUnreadMark(
  state: RemoteControlManuallyUnreadChats,
  chatKey: string,
  unread: boolean,
): RemoteControlManuallyUnreadChats {
  if (chatKey !== state.viewedKey || state.keys.has(chatKey) === unread) {
    return state;
  }
  const keys = new Set(state.keys);
  if (unread) keys.add(chatKey);
  else keys.delete(chatKey);
  return { ...state, keys };
}

/**
 * The viewed chat key to read, or `null` while the reader holds it unread.
 * Checked against the session and viewed key the set belongs to, so a set not
 * yet emptied for a changed view never holds the new chat.
 */
export function viewedChatReadKey(
  state: RemoteControlManuallyUnreadChats,
  sessionId: string,
  viewedKey: string | null,
): string | null {
  return viewedKey !== null &&
    state.sessionId === sessionId &&
    state.viewedKey === viewedKey &&
    state.keys.has(viewedKey)
    ? null
    : viewedKey;
}

/** The Activity chat key a `portal.chat.set_unread` payload addresses. */
export function remoteControlChatSetUnreadKey(
  payload: RemoteControlChatSetUnreadPayload,
): string {
  return payload.scope === 'worktree'
    ? sidebarActivityWorktreeChatKey(
        payload.projectId,
        payload.worktreeId,
        payload.chatId,
      )
    : sidebarActivityStandaloneChatKey(payload.projectLocalId, payload.chatId);
}

/** Drops `chatKey`'s receipt. Returns `receipts` itself when it had none. */
export function withoutReadReceipt(
  receipts: RemoteControlChatReadReceipts,
  chatKey: string,
): RemoteControlChatReadReceipts {
  if (!receipts.has(chatKey)) return receipts;
  const next = new Map(receipts);
  next.delete(chatKey);
  return next;
}
