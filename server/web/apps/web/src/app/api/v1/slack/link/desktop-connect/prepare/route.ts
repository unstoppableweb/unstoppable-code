import { slackDesktopConnectPrepareRequestSchema } from '@canopy/protocol/slack-link';
import { v1Route } from '@/lib/observability/api-route';
import { prepareSlackDesktopConnect } from '@/lib/slack/link/desktop-connect';
import {
  desktopConnectResponse,
  readDesktopConnectBody,
} from '@/lib/slack/link/desktop-connect-http';

export const dynamic = 'force-dynamic';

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
