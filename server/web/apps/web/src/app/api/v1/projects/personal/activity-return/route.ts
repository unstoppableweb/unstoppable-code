import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parsePersonalActivityReturnRequest,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { returnMisfiledActivityToPersonal } from '@/lib/telemetry/activity-ownership-transfer';

/**
 * Return a Personal checkout's activity that was uploaded to an organization
 * before CAN-3515 to the member (CAN-3517). The desktop asks for it once per
 * Personal workspace; the server verifies that no instance of the
 * organization binds the checkout for the member before anything moves. A
 * growth route, like the move: it requires the org-projects rollout flag.
 */
export const POST = v1Route(
  'projects/personal/activity-return',
  async (request: Request): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'activity-transfer',
    );
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = parsePersonalActivityReturnRequest(body.value);
    if (!parsed.ok) return jsonError(400, parsed.error);

    try {
      return Response.json(
        await returnMisfiledActivityToPersonal(auth.user, parsed.value),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
