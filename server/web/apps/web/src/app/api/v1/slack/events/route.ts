// The Slack app's Events API Request URL (CAN-7605). Slack's v0 request
// signature over the raw body is the authentication: no session, API key or
// origin check applies, and the handler reads the body itself. See
// `lib/slack/events.ts`.

import { v1Route } from '@/lib/observability/api-route';
import { receiveSlackEvent } from '@/lib/slack/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'slack/events',
  async (request: Request): Promise<Response> => receiveSlackEvent(request),
);
