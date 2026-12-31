// Rules for the per-worktree chat-state notice record: which chat shows a
// failure, when a failure may replace the live notice, and when a closed
// chat's failure is dropped. Pure, so the store and the UI share them.

import type { ChatStateNotice } from './state';

/**
 * Whether a chat's composer shows the scope's notice: a `command_failed`
 * scoped to one chat shows only there; every other notice is view-wide.
 * With no `chatId` (a caller with no chat in view), every notice applies.
 */
export function chatStateNoticeShowsInChat(
  notice: ChatStateNotice,
  chatId: string | undefined,
): boolean {
  return (
    notice.chatId === undefined ||
    chatId === undefined ||
    notice.chatId === chatId
  );
}

/**
 * Record a `command_failed` notice for a scope. A chat-scoped failure never
 * replaces a live view-wide `conflict`, `unconfirmed` or `unavailable`
 * notice: the chat filter would erase it from the chat on screen for a
 * failure in a chat nobody is looking at. A worktree-wide failure still
 * replaces it, as before: it shows in every chat, so nothing is hidden from
 * the chat on screen. Between two failures, the later one wins.
 */
export function withCommandFailedNotice(
  notices: Record<string, ChatStateNotice>,
  key: string,
  notice: ChatStateNotice,
):
  | { chatStateNotices: Record<string, ChatStateNotice> }
  | Record<never, never> {
  const current = notices[key];
  if (
    notice.chatId !== undefined &&
    current !== undefined &&
    current.kind !== 'command_failed'
  ) {
    return {};
  }
  return { chatStateNotices: { ...notices, [key]: notice } };
}

/**
 * Drop a failure scoped to a chat no longer open in the scope (closed or
 * archived, here or in another window), so it can't sit in the store with
 * no chat to show it. Returns the same map when nothing changes.
 */
export function pruneClosedChatNotice(
  notices: Record<string, ChatStateNotice>,
  key: string,
  tabs: readonly { id: string }[],
): Record<string, ChatStateNotice> {
  const scopedChatId = notices[key]?.chatId;
  if (scopedChatId === undefined) return notices;
  if (tabs.some((tab) => tab.id === scopedChatId)) return notices;
  const rest = { ...notices };
  delete rest[key];
  return rest;
}
