import { gatewayAuthorizationSchema } from '@canopy/protocol/model-gateway';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { authorizeGatewayConnection } from '@/lib/model-gateway/service';

/** Secret-free authorization for the desktop's local connection operation. */
export const POST = v1Route(
  'settings/ai-gateway/authorize',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const body = await parseJsonBody(request, { maxBytes: 1024 });
    if (!body.ok) return body.response;
    const scope = gatewayAuthorizationSchema.safeParse(body.body);
    if (!scope.success) return jsonError(400, 'Invalid AI gateway scope.');
    try {
      return Response.json(
        {
          organizationId: await authorizeGatewayConnection(
            auth.user,
            scope.data.scope,
            scope.data.intent,
          ),
        },
        { headers: { 'cache-control': 'private, no-store' } },
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
