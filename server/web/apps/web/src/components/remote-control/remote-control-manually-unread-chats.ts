import type { RemoteControlChatSetUnreadPayload } from '@canopy/protocol/remote-control/shell';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
} from '@canopy/app-state';
import type { RemoteControlChatReadReceipts } from './remote-control-chats-read-receipts';

export interface RemoteControlManuallyUnreadChats {
  readonly sessionId: string;
  readonly viewedKey: string | null;
  readonly keys: ReadonlySet<string>;
}

const NO_KEYS: ReadonlySet<string> = new Set();

export function noManuallyUnreadChats(
  sessionId: string,
): RemoteControlManuallyUnreadChats {
  return { sessionId, viewedKey: null, keys: NO_KEYS };
}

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

export function withoutReadReceipt(
  receipts: RemoteControlChatReadReceipts,
  chatKey: string,
): RemoteControlChatReadReceipts {
  if (!receipts.has(chatKey)) return receipts;
  const next = new Map(receipts);
  next.delete(chatKey);
  return next;
}
