import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parseActivityTransferRequest,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { returnConvertedActivityToPersonal } from '@/lib/telemetry/activity-ownership-transfer';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * Return a moved checkout's activity to Personal when the member moves the
 * project back (CAN-3418). Recovery, like detach: reachable with the
 * org-projects flag off.
 */
export const POST = v1Route(
  'projects/[projectId]/activity-transfer/reverse',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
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
    const parsed = parseActivityTransferRequest(body.value);
    if (!parsed.ok) return jsonError(400, parsed.error);

    const { projectId } = await context.params;
    try {
      return Response.json(
        await returnConvertedActivityToPersonal(
          auth.user,
          projectId,
          parsed.value,
        ),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
