import { v1Route } from '@/lib/observability/api-route';
import {
  handleSlackLinkMove,
  handleSlackLinkRemove,
} from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

export const DELETE = v1Route(
  'settings/slack-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleSlackLinkRemove(request, (await params).linkId),
);

export const PATCH = v1Route(
  'settings/slack-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleSlackLinkMove(request, (await params).linkId),
);
