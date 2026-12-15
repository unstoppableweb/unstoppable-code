import { v1Route } from '@/lib/observability/api-route';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import {
  MAX_BOT_AVATAR_REQUEST_BYTES,
  storeBotAvatarImage,
} from '@/lib/bots/bot-avatar-image';
import { consumeBotAvatarUploadRateLimit } from '@/lib/bots/bot-avatar-rate-limit';

/**
 * A signed-in person's desktop stores a Bot's image avatar with their
 * profile pictures, for the Slack line that names the Bot
 * (`lib/bots/bot-avatar-image.ts`). A guest or a service account has no
 * profile to store it in, so it is refused before the body is read, as is a
 * person past their hourly upload budget.
 */
export const POST = v1Route('bots/avatars', async (request: Request) => {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  if (auth.user.isServiceAccount || isGuestPrincipal(auth.user)) {
    return Response.json(
      { error: 'Log in to store Bot pictures.' },
      { status: 403 },
    );
  }
  const rateLimit = consumeBotAvatarUploadRateLimit(auth.user.id);
  if (rateLimit.limited) {
    return Response.json(
      { error: 'Too many Bot picture uploads. Try again later.' },
      {
        status: 429,
        headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      },
    );
  }
  let bodyText: string;
  try {
    bodyText = await readBoundedRequestText(
      request,
      MAX_BOT_AVATAR_REQUEST_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json(
        { error: 'That picture is too large.' },
        { status: 413 },
      );
    }
    throw error;
  }
  const result = await storeBotAvatarImage(auth.user.externalId, bodyText);
  if (!result.ok) {
    return Response.json(
      {
        error: result.error,
        ...(result.code === undefined ? {} : { code: result.code }),
      },
      { status: result.status },
    );
  }
  return Response.json(result.body);
});
