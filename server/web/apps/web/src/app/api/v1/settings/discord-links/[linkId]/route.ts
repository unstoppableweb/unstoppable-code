import {
  handleDiscordLinkMove,
  handleDiscordLinkRemove,
} from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const DELETE = v1Route(
  'settings/discord-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleDiscordLinkRemove(request, (await params).linkId),
);

export const PATCH = v1Route(
  'settings/discord-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleDiscordLinkMove(request, (await params).linkId),
);
