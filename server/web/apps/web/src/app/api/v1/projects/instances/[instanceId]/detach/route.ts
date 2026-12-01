import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  requireOrgProjectsApiUser,
  jsonError,
} from '@/lib/tracked-workspaces/bearer-support';
import { isUuid } from '@/lib/uuid';
import { detachInstance } from '@/lib/tracked-workspaces/tracked-workspace-instances';

interface RouteContext {
  params: Promise<{ instanceId: string }>;
}

export const POST = v1Route(
  'projects/instances/[instanceId]/detach',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(auth.user.id, 'detach');
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    const { instanceId } = await context.params;
    const query = new URL(request.url).searchParams;
    const operationId = query.get('operationId');
    const generation = query.get('fencingGeneration');
    const fenced = operationId !== null || generation !== null;
    if (
      fenced &&
      (!operationId ||
        !isUuid(operationId) ||
        generation === null ||
        !/^\d+$/.test(generation) ||
        !Number.isSafeInteger(Number(generation)))
    )
      return jsonError(400, 'Invalid setup cancellation fence');
    try {
      return Response.json(
        await (fenced && operationId && generation !== null
          ? detachInstance(auth.user, instanceId, {
              operationId,
              fencingGeneration: Number(generation),
            })
          : detachInstance(auth.user, instanceId)),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
