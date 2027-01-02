import type { PersistedChatTab } from '../types';

type ChatNameSource = Pick<
  PersistedChatTab,
  'kind' | 'title' | 'description' | 'customTitle' | 'createdAt'
>;

const PLACEHOLDER_CHAT_TITLE = 'new chat';

function usableName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === PLACEHOLDER_CHAT_TITLE) {
    return undefined;
  }
  return trimmed;
}

export function deriveWorktreeChatName(
  tabs: readonly ChatNameSource[],
): string | undefined {
  const chats = tabs
    .filter((tab) => (tab.kind ?? 'chat') === 'chat')
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const chat of chats) {
    const name =
      chat.customTitle?.trim() ||
      usableName(chat.description) ||
      usableName(chat.title);
    if (name) return name;
  }
  return undefined;
}
