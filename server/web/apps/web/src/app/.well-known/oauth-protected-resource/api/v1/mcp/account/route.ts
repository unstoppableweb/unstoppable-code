import { protectedResourceMetadata } from '@/lib/oauth-server/metadata';
import { resolveEnabledOAuthServer } from '@/lib/oauth-server/route-gate';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  '.well-known/oauth-protected-resource/api/v1/mcp/account',
  async (request: Request): Promise<Response> => {
    const identity = await resolveEnabledOAuthServer(request);
    if (identity instanceof Response) return identity;
    return Response.json(protectedResourceMetadata(identity, 'account'), {
      headers: { 'Cache-Control': 'public, max-age=300' },
    });
  },
);
