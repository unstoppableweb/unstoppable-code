import { v1Route } from '@/lib/observability/api-route';
import {
  handleTelegramLinkMove,
  handleTelegramLinkRemove,
} from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

// `account.telegram.link.remove` (CAN-9005): unlink and revoke together.
export const DELETE = v1Route(
  'settings/telegram-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleTelegramLinkRemove(request, (await params).linkId),
);

// `account.telegram.link.move`: Change computer, with no new handshake.
export const PATCH = v1Route(
  'settings/telegram-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleTelegramLinkMove(request, (await params).linkId),
);
