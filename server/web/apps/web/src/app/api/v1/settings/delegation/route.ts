import { accountDelegationSettingsUpdateSchema } from '@canopy/protocol/settings/account-delegation';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import {
  readAccountDelegationSettings,
  updateAccountDelegationSettings,
} from '@/lib/account/delegation-settings-service';

export const dynamic = 'force-dynamic';

// Account → Delegation (CAN-7571): the signed-in owner's cloud delegation
// limits. Not found while cloud managed delegation is off for them, as the
// page is. An agent never calls this: the limits bound what agents may
// start (see the agent-actions allowlist).

const NO_STORE = { 'cache-control': 'private, no-store' } as const;

export const GET = v1Route(
  'settings/delegation',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!(await isCloudManagedDelegationEnabledFor(auth.user)))
      return jsonError(404, 'Not found');
    return Response.json(await readAccountDelegationSettings(auth.user), {
      headers: NO_STORE,
    });
  },
);

export const PATCH = v1Route(
  'settings/delegation',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!(await isCloudManagedDelegationEnabledFor(auth.user)))
      return jsonError(404, 'Not found');
    const body = await parseJsonBody(request, { maxBytes: 4 * 1024 });
    if (!body.ok) return body.response;
    const input = accountDelegationSettingsUpdateSchema.safeParse(body.body);
    if (!input.success)
      return jsonError(
        400,
        'Send maxDepth from 1 to 8, maxConcurrent from 1 to 64, or both.',
      );
    return Response.json(
      await updateAccountDelegationSettings(auth.user, input.data),
      { headers: NO_STORE },
    );
  },
);
