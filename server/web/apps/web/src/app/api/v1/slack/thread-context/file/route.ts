import { v1Route } from '@/lib/observability/api-route';
import { openSlackThreadFile } from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The service answers within its own 25-second deadline. Advisory only in
// this app's self-hosted standalone runtime (`next start` doesn't enforce
// it).
export const maxDuration = 30;

/**
 * Slack thread context, one file (CAN-7749): a file from a message a read of
 * the caller's own Slack tab returned, by its opaque handle. Authenticated by
 * the desktop's key. Body `{ chatId, handle }`.
 */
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
