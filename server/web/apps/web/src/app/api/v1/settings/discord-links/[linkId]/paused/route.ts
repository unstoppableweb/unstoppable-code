import { handleDiscordLinkPause } from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const PUT = v1Route(
  'settings/discord-links/[linkId]/paused',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleDiscordLinkPause(request, (await params).linkId),
);
