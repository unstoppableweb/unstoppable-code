export const REMOTE_CONTROL_CHAT_GROUP_ID = 'group-chat';

export function remoteControlChatPanelId(chatId: string): string {
  return `panel-chat-${chatId}`;
}

export function remoteControlChatIdFromInstance(
  instance: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const chatTabId = instance?.chatTabId;
  if (!chatTabId || chatTabId === 'current') return undefined;
  return chatTabId;
}
