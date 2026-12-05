import { handleDiscordConversationRead } from '@/lib/discord/conversation-read';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `conversation.read` for a Discord tab (CAN-9007): earlier messages of the
 * caller's own tab's Discord conversation. Authenticated by the desktop's
 * key. Body `{ chatId, cursor? }`.
 */
export const POST = v1Route(
  'discord/conversation',
  handleDiscordConversationRead,
);
