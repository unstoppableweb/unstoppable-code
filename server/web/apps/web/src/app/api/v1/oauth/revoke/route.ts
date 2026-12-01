import { v1Route } from '@/lib/observability/api-route';
import { authenticateOAuthClient } from '@/lib/oauth-server/client-authentication';
import { handleRevokeRequest } from '@/lib/oauth-server/revoke-endpoint';
import { oauthError, readOAuthForm } from '@/lib/oauth-server/oauth-http';
import { resolveEnabledOAuthServer } from '@/lib/oauth-server/route-gate';

export const POST = v1Route(
  'oauth/revoke',
  async (request: Request): Promise<Response> => {
    const identity = await resolveEnabledOAuthServer(request);
    if (identity instanceof Response) return identity;
    const form = await readOAuthForm(request);
    if (!form.ok) return oauthError('invalid_request');
    const auth = await authenticateOAuthClient(request, form.params, identity);
    if (!auth.ok) return auth.response;
    return handleRevokeRequest(auth.params, identity);
  },
);
