import { v1Route } from '@/lib/observability/api-route';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';
import { requestSlackThreadUpdates } from '@/lib/slack/thread-updates';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
