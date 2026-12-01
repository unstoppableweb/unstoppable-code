import { slackDesktopConnectRequestSchema } from '@canopy/protocol/slack-link';
import { v1Route } from '@/lib/observability/api-route';
import { runSlackDesktopConnect } from '@/lib/slack/link/desktop-connect';
import {
  desktopConnectResponse,
  readDesktopConnectBody,
} from '@/lib/slack/link/desktop-connect-http';

export const dynamic = 'force-dynamic';
// The pairing wait is bounded at 60 seconds in the service. Advisory only in
// this app's self-hosted standalone runtime (`next start` doesn't enforce
// it); the Gateway timeout in front of the web pods is 300 seconds.
export const maxDuration = 90;

/**
 * Desktop Connect Slack, step two (CAN-7606): pairs this computer for agents
 * when needed and returns a single-use connect intent the browser page
 * redeems. Authenticated by the desktop's key; dropping the request cancels
 * the pairing.
 */
export const POST = v1Route(
  'slack/link/desktop-connect',
  async (request: Request): Promise<Response> => {
    const body = await readDesktopConnectBody(
      request,
      slackDesktopConnectRequestSchema,
    );
    if (!body.ok) return desktopConnectResponse(body);
    return desktopConnectResponse(
      await runSlackDesktopConnect(request, body.value),
    );
  },
);
