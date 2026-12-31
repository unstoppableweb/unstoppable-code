import { messagingDesktopSetupPrepareRequestSchema } from '@canopy/protocol/messaging-channels/desktop-setup';
import { v1Route } from '@/lib/observability/api-route';
import {
  messagingDesktopSetupResponse,
  readDesktopSetupBody,
} from '@/lib/messaging-channels/desktop-setup/http';
import { prepareDesktopSetup } from '@/lib/messaging-channels/desktop-setup/service';

export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'messaging/desktop-setup/prepare',
  async (request: Request): Promise<Response> => {
    const body = await readDesktopSetupBody(
      request,
      messagingDesktopSetupPrepareRequestSchema,
    );
    if (!body.ok) return messagingDesktopSetupResponse(body);
    return messagingDesktopSetupResponse(
      await prepareDesktopSetup(request, body.value),
    );
  },
);
