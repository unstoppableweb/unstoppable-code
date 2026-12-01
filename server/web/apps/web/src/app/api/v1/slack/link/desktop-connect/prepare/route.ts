import { slackDesktopConnectPrepareRequestSchema } from '@canopy/protocol/slack-link';
import { v1Route } from '@/lib/observability/api-route';
import { prepareSlackDesktopConnect } from '@/lib/slack/link/desktop-connect';
import {
  desktopConnectResponse,
  readDesktopConnectBody,
} from '@/lib/slack/link/desktop-connect-http';

export const dynamic = 'force-dynamic';

/**
 * Desktop Connect Slack, step one (CAN-7606): checks this computer belongs
 * to the account and would be admitted, before the desktop changes any
 * setting, and returns the hosted root relay device id it arms its
 * prompt-free pairing expectation with. Authenticated by the desktop's key.
 */
export const POST = v1Route(
  'slack/link/desktop-connect/prepare',
  async (request: Request): Promise<Response> => {
    const body = await readDesktopConnectBody(
      request,
      slackDesktopConnectPrepareRequestSchema,
    );
    if (!body.ok) return desktopConnectResponse(body);
    return desktopConnectResponse(
      await prepareSlackDesktopConnect(request, body.value),
    );
  },
);
