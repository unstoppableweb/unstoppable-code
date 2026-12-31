import { v1Route } from '@/lib/observability/api-route';
import { openSlackThreadFile } from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export const POST = v1Route(
  'slack/thread-context/file',
  async (request: Request): Promise<Response> =>
    slackThreadContextResponse(
      await openSlackThreadFile(
        request,
        await readSlackThreadContextBody(request),
      ),
    ),
);
