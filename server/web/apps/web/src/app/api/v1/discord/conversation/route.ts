import { handleDiscordConversationRead } from '@/lib/discord/conversation-read';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'discord/conversation',
  handleDiscordConversationRead,
);
