import { v1Route } from '@/lib/observability/api-route';
import {
  handleTelegramLinkMove,
  handleTelegramLinkRemove,
} from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

export const DELETE = v1Route(
  'settings/telegram-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleTelegramLinkRemove(request, (await params).linkId),
);

export const PATCH = v1Route(
  'settings/telegram-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleTelegramLinkMove(request, (await params).linkId),
);
