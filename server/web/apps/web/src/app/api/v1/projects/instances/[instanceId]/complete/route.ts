import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parseCompleteRequest,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { completeInstance } from '@/lib/tracked-workspaces/tracked-workspace-instances';

interface RouteContext {
  params: Promise<{ instanceId: string }>;
}

export const POST = v1Route(
  'projects/instances/[instanceId]/complete',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'complete',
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
    const parsed = parseCompleteRequest(body.value);
    if (!parsed.ok) return jsonError(400, parsed.error);

    const { instanceId } = await context.params;
    try {
      return Response.json(
        await completeInstance(auth.user, instanceId, parsed.value),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
