import { slackDesktopConnectRequestSchema } from '@canopy/protocol/slack-link';
import { v1Route } from '@/lib/observability/api-route';
import { runSlackDesktopConnect } from '@/lib/slack/link/desktop-connect';
import {
  desktopConnectResponse,
  readDesktopConnectBody,
} from '@/lib/slack/link/desktop-connect-http';

export const dynamic = 'force-dynamic';
export const maxDuration = 90;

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
