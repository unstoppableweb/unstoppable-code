import { authorizationServerMetadata } from '@/lib/oauth-server/metadata';
import { resolveEnabledOAuthServer } from '@/lib/oauth-server/route-gate';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  '.well-known/oauth-authorization-server/api/v1/oauth',
  async (request: Request): Promise<Response> => {
    const identity = await resolveEnabledOAuthServer(request);
    if (identity instanceof Response) return identity;
    return Response.json(authorizationServerMetadata(identity), {
      headers: { 'Cache-Control': 'public, max-age=300' },
    });
  },
);
