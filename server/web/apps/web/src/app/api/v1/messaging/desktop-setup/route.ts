import { messagingDesktopSetupRequestSchema } from '@canopy/protocol/messaging-channels/desktop-setup';
import { v1Route } from '@/lib/observability/api-route';
import {
  messagingDesktopSetupResponse,
  readDesktopSetupBody,
} from '@/lib/messaging-channels/desktop-setup/http';
import { runDesktopSetup } from '@/lib/messaging-channels/desktop-setup/service';

export const dynamic = 'force-dynamic';
// The pairing wait is bounded at 60 seconds in the service. Advisory only in
// this app's self-hosted standalone runtime (`next start` doesn't enforce
// it); the Gateway timeout in front of the web pods is 300 seconds.
export const maxDuration = 90;

/**
 * Messaging desktop setup, step two: pairs this computer for agents when
 * needed and returns its agent remote id, which the channel step names it
 * by. Authenticated by the desktop's key; dropping the request cancels the
 * pairing.
 */
export const POST = v1Route(
  'messaging/desktop-setup',
  async (request: Request): Promise<Response> => {
    const body = await readDesktopSetupBody(
      request,
      messagingDesktopSetupRequestSchema,
    );
    if (!body.ok) return messagingDesktopSetupResponse(body);
    return messagingDesktopSetupResponse(
      await runDesktopSetup(request, body.value),
    );
  },
);
