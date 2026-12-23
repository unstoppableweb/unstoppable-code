// Opening one of the shown Bot's conversations from its Conversations panel.
// Kept apart from the panel so the request reads without its UI.
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { BotConversation } from '@canopy/ui-app/bots';
import type { AppAdvisorStore } from '@/stores/appAdvisorStore';

const ENTRY_KEY_PREFIX = 'entry-';
const CHAT_KEY_PREFIX = 'chat-';

/** A Work Entry's key among a Bot's conversations. */
export function entryKey(entryId: string): string {
  return `${ENTRY_KEY_PREFIX}${entryId}`;
}

/** A chat beside the Primary's key among a Bot's conversations. */
export function chatKey(chatId: string): string {
  return `${CHAT_KEY_PREFIX}${chatId}`;
}

/**
 * What opening one of the shown Bot's conversations asks for. The Primary
 * row names the Primary chat, so it shows the Primary also while a chat
 * beside it shows: the Bot alone opens on the tab its Primary scope last
 * showed (CAN-10887).
 */
export function botConversationOpenRequest(
  botId: BotId,
  conversation: BotConversation,
  primaryChatId: string | null,
): Parameters<AppAdvisorStore['openDocked']>[0] {
  const orchestrator = botId === APP_ADVISOR_BOT_ID;
  const chatId =
    conversation.source.kind === 'primary'
      ? primaryChatId
      : conversation.key.startsWith(CHAT_KEY_PREFIX)
        ? conversation.key.slice(CHAT_KEY_PREFIX.length)
        : null;
  if (chatId !== null) return orchestrator ? { chatId } : { botId, chatId };
  if (conversation.source.kind === 'primary') return { botId };
  const workEntryId = conversation.key.slice(ENTRY_KEY_PREFIX.length);
  return orchestrator ? { workEntryId } : { botId, workEntryId };
}
