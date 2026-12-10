import { accountSendWhileRunningUpdateSchema } from '@canopy/protocol/settings/account-send-while-running';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getAccountSendWhileRunning,
  updateAccountSendWhileRunning,
} from '@/lib/account/send-while-running-service';

export const dynamic = 'force-dynamic';

// Account → Appearance → "When a turn is running" (CAN-7352): the account's
// Steer or Queue choice, and whether Labs "Steer by default" shows the row.

export const GET = accountRoute(
  'appearance-send-while-running',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json(await getAccountSendWhileRunning(authResult.user));
  },
);

export const PUT = accountRoute(
  'appearance-send-while-running',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonError(400, 'Request body must be valid JSON');
    }
    const input = accountSendWhileRunningUpdateSchema.safeParse(body);
    if (!input.success) {
      return jsonError(400, 'Send sendWhileRunning as steer or queue');
    }

    return Response.json(
      await updateAccountSendWhileRunning(
        authResult.user,
        input.data.sendWhileRunning,
      ),
    );
  },
);
