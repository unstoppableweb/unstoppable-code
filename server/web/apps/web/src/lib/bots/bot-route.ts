import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import {
  parseSharedBotReaderVersion,
  SHARED_BOT_READER_VERSION_HEADER,
} from '@canopy/protocol/bots';
import { MAX_SHARED_BOT_REQUEST_BYTES, serializeBotError } from './bot-service';

/**
 * `read` serves any API user. `write` (create, update, delete, publish,
 * revoke) serves only a signed-in person: sharing a Bot is a person-only
 * flow, so a service-account key or a guest (desktop guest key or browser
 * guest session) is refused before the body is read or the service runs.
 * Neither can then create, own, share or publish a Bot.
 */
export type BotRouteMode = 'read' | 'write';

function refuseBotWriter(user: CurrentCanopyApiUser): Response | null {
  if (user.isServiceAccount) {
    return Response.json(
      { error: "A service account can't share Bots." },
      { status: 403 },
    );
  }
  if (isGuestPrincipal(user)) {
    return Response.json({ error: 'Log in to share Bots.' }, { status: 403 });
  }
  return null;
}

/**
 * Runs a shared Bot route for the signed-in API user and maps service
 * errors to responses, so each handler only calls the service.
 */
export async function botApiRoute(
  request: Request,
  mode: BotRouteMode,
  action: (user: CurrentCanopyApiUser) => Promise<Response>,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  if (mode === 'write') {
    const refusal = refuseBotWriter(auth.user);
    if (refusal) return refusal;
  }
  try {
    return await action(auth.user);
  } catch (error) {
    const response = serializeBotError(error);
    if (response) return response;
    throw error;
  }
}

/** A create or update body, refused with a 413 past the shared Bot cap. */
export function readBotRequestBody(request: Request): Promise<string> {
  return readBoundedRequestText(request, MAX_SHARED_BOT_REQUEST_BYTES);
}

/**
 * The shared Bot reader version a request reads (CAN-9947): every reply
 * that carries a Bot document is served at it.
 */
export function botReaderVersion(request: Request): number {
  return parseSharedBotReaderVersion(
    request.headers.get(SHARED_BOT_READER_VERSION_HEADER),
  );
}
