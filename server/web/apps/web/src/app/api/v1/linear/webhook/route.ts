// The "Unstoppable" Linear app's webhook (CAN-10229). Linear's signature
// over the raw body is the authentication: no session, API key or origin
// check applies, and the handler reads the body itself. See
// `lib/linear-app/receiver.ts`.

import { receiveLinearWebhook } from '@/lib/linear-app/receiver';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'linear/webhook',
  async (request: Request): Promise<Response> => receiveLinearWebhook(request),
);
