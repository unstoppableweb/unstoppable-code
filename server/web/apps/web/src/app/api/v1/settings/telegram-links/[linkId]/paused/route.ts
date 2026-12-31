import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramLinkPause } from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

export const PUT = v1Route(
  'settings/telegram-links/[linkId]/paused',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleTelegramLinkPause(request, (await params).linkId),
);
