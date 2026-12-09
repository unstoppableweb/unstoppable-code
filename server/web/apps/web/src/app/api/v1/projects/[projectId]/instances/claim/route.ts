import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parseClaimRequest,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { claimInstance } from '@/lib/tracked-workspaces/tracked-workspace-instances';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

export const POST = v1Route(
  'projects/[projectId]/instances/claim',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(auth.user.id, 'claim');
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
    const parsed = parseClaimRequest(body.value);
    if (!parsed.ok) return jsonError(400, parsed.error);

    const { projectId } = await context.params;
    try {
      return Response.json(
        await claimInstance(auth.user, projectId, parsed.value),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
