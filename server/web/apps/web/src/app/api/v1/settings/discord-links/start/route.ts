import { handleDiscordLinkStart } from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// `account.discord.link.start` (CAN-9007): Discord's authorize URL, identity
// only, for one of the person's computers.
export const POST = v1Route(
  'settings/discord-links/start',
  handleDiscordLinkStart,
);
