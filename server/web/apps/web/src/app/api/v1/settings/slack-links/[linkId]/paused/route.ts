import { v1Route } from '@/lib/observability/api-route';
import { handleSlackLinkPause } from '@/lib/settings/slack-link-pause';

export const dynamic = 'force-dynamic';

// `account.slack.link.pause` (CAN-9004): Pause or Resume from Settings →
// Connections.
export const PUT = v1Route(
  'settings/slack-links/[linkId]/paused',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleSlackLinkPause(request, (await params).linkId),
);
