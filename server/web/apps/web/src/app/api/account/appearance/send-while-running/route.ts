import { accountSendWhileRunningUpdateInputSchema } from '@canopy/protocol/settings/account-send-while-running';
import { accountRoute } from '@/lib/observability/api-route';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';
import {
  getAccountSendWhileRunning,
  updateAccountSendWhileRunning,
} from '@/lib/account/send-while-running-service';
import {
  loadedAccount,
  refuseOtherAccount,
} from '@/lib/account/account-precondition';

export const dynamic = 'force-dynamic';

// Account → Appearance → "When a turn is running" (CAN-7352): the account's
// Steer or Queue choice, and whether Labs "Steer by default" shows the row.
// The read names the account it is for, and a save for any other account is
// refused before it writes (CAN-9860).

export const GET = accountRoute(
  'appearance-send-while-running',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    return Response.json({
      ...(await getAccountSendWhileRunning(authResult.user)),
      account: loadedAccount(authResult.user),
    });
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
    const input = accountSendWhileRunningUpdateInputSchema.safeParse(body);
    if (!input.success) {
      return jsonError(
        400,
        'Send sendWhileRunning as steer or queue, with account',
      );
    }
    const refused = refuseOtherAccount(authResult.user, input.data.account);
    if (refused !== null) return refused;

    return Response.json(
      await updateAccountSendWhileRunning(
        authResult.user,
        input.data.sendWhileRunning,
      ),
    );
  },
);
