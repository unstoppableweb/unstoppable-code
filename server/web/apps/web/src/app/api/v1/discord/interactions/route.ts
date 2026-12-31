import { handleDiscordInteraction } from '@/lib/discord/interactions-service';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'discord/interactions',
  async (request: Request): Promise<Response> =>
    handleDiscordInteraction(request),
);
