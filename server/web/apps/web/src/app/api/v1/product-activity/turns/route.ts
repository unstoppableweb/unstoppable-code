import { after } from 'next/server';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { recordDesktopChatTurnActivity } from '@/lib/product-activity/product-activity-service';
import { parseProductActivityTurnRequest } from '@/lib/product-activity/turn-signal-contracts';
import { consumeProductActivityTurnRateLimit } from '@/lib/product-activity/turn-signal-rate-limit';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';

export const dynamic = 'force-dynamic';

const MAX_PRODUCT_ACTIVITY_TURN_REQUEST_BYTES = 4 * 1024;

function json(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers });
}

export async function handleProductActivityTurnPost(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return json({ error: auth.error }, auth.status);

  const rateLimit = consumeProductActivityTurnRateLimit(auth.user.id);
  if (rateLimit.limited) {
    return json({ error: 'Too many product activity requests' }, 429, {
      'Retry-After': String(rateLimit.retryAfterSeconds),
    });
  }

  let text: string;
  try {
    text = await readBoundedRequestText(
      request,
      MAX_PRODUCT_ACTIVITY_TURN_REQUEST_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return json({ error: error.message }, 413);
    }
    return json({ error: 'Unable to read request body' }, 400);
  }
  const parsed = parseProductActivityTurnRequest(text);
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  await recordDesktopChatTurnActivity(
    {
      ...parsed.value,
      user: auth.user,
      headers: request.headers,
    },
    { after },
  );
  return json({ accepted: true }, 202);
}

export const POST = v1Route(
  'product-activity/turns',
  handleProductActivityTurnPost,
);
