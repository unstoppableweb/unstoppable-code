import { handleDiscordLinkCallback } from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Discord's redirect after Discord sign-in (CAN-9007). Links the Discord user
 * to the signed-in account that started the link and to its computer, then
 * sends the browser (303) to Settings → Connections with `?discord=<outcome>`.
 * Signed out, it sends the browser to sign in and back first.
 */
export const GET = v1Route('discord/link/callback', handleDiscordLinkCallback);
