// Discord's interactions endpoint for `/ask` (CAN-9007). Discord's Ed25519
// signature over the timestamp and the raw body is the authentication: no
// session, API key or origin check applies, and the handler reads the body
// itself. See `lib/discord/interactions-service.ts`.

import { handleDiscordInteraction } from '@/lib/discord/interactions-service';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'discord/interactions',
  async (request: Request): Promise<Response> =>
    handleDiscordInteraction(request),
);
