import { handleDiscordLinksRead } from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// Settings → Connections → Discord (CAN-9007): `account.discord.link.read`.
export const GET = v1Route('settings/discord-links', handleDiscordLinksRead);
