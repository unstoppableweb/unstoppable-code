import { v1Route } from '@/lib/observability/api-route';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';
import { requestSlackThreadUpdates } from '@/lib/slack/thread-updates';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Slack thread updates wake (slack work tracking): after a turn ends in the
 * caller's own Slack tab, asks the reply worker to check that tab's tracked
 * requests soon. Authenticated by the desktop's key. Body `{ chatId }`;
 * answers `{ ok: true }` whether or not anything matched.
 */
export const POST = v1Route(
  'slack/thread-updates',
  async (request: Request): Promise<Response> =>
    slackThreadContextResponse(
      await requestSlackThreadUpdates(
        request,
        await readSlackThreadContextBody(request),
      ),
    ),
);
