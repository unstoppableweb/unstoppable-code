import { v1Route } from '@/lib/observability/api-route';
import { readSlackThreadContext } from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export const POST = v1Route(
  'slack/thread-context',
  async (request: Request): Promise<Response> =>
    slackThreadContextResponse(
      await readSlackThreadContext(
        request,
        await readSlackThreadContextBody(request),
      ),
    ),
);
