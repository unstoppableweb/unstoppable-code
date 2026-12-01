import { v1Route } from '@/lib/observability/api-route';
import { readSlackThreadContext } from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The service answers within its own 15-second deadline. Advisory only in
// this app's self-hosted standalone runtime (`next start` doesn't enforce
// it).
export const maxDuration = 30;

/**
 * Slack thread context, one page (CAN-7749): the thread behind the latest
 * request in the caller's own Slack tab, bounded by that request message.
 * Authenticated by the desktop's key. Body `{ chatId, cursor? }`.
 */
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
