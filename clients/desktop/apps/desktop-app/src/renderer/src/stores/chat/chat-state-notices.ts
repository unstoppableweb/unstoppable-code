import type { ChatStateNotice } from './state';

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

export function pruneClosedChatNotice(
  notices: Record<string, ChatStateNotice>,
  key: string,
  tabs: readonly { id: string }[],
): Record<string, ChatStateNotice> {
  const scopedChatId = notices[key]?.chatId ?? notices[key]?.failedCreateId;
  if (scopedChatId === undefined) return notices;
  if (tabs.some((tab) => tab.id === scopedChatId)) return notices;
  const rest = { ...notices };
  delete rest[key];
  return rest;
}
