import { messagingDesktopSetupRequestSchema } from '@canopy/protocol/messaging-channels/desktop-setup';
import { v1Route } from '@/lib/observability/api-route';
import {
  messagingDesktopSetupResponse,
  readDesktopSetupBody,
} from '@/lib/messaging-channels/desktop-setup/http';
import { runDesktopSetup } from '@/lib/messaging-channels/desktop-setup/service';

export const dynamic = 'force-dynamic';
export const maxDuration = 90;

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
