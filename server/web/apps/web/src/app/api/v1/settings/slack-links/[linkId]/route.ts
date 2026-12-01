import { v1Route } from '@/lib/observability/api-route';
import {
  handleSlackLinkMove,
  handleSlackLinkRemove,
} from '@/lib/slack/link/settings-routes';

export const dynamic = 'force-dynamic';

// `account.slack.link.remove` (CAN-7606): unlink and revoke the connection.
export const DELETE = v1Route(
  'settings/slack-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleSlackLinkRemove(request, (await params).linkId),
);

// `account.slack.link.move`: Change computer, with no new Slack sign-in.
export const PATCH = v1Route(
  'settings/slack-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> => handleSlackLinkMove(request, (await params).linkId),
);
