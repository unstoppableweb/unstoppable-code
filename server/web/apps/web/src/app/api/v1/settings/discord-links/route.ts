import { handleDiscordLinksRead } from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/discord-links', handleDiscordLinksRead);
