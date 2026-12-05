import {
  handleDiscordLinkMove,
  handleDiscordLinkRemove,
} from '@/lib/discord/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// `account.discord.link.remove` (CAN-9007): unlink and revoke the connection.
export const DELETE = v1Route(
  'settings/discord-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleDiscordLinkRemove(request, (await params).linkId),
);

// `account.discord.link.move`: Change computer, with no new Discord sign-in.
export const PATCH = v1Route(
  'settings/discord-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleDiscordLinkMove(request, (await params).linkId),
);
