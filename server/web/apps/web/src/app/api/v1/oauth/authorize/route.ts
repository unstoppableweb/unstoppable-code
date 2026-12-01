import { v1Route } from '@/lib/observability/api-route';
import {
  authorizationRequestContext,
  validateAuthorizationRequest,
} from '@/lib/oauth-server/authorization-request';
import { resolveEnabledOAuthServer } from '@/lib/oauth-server/route-gate';

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  });
}

export const GET = v1Route(
  'oauth/authorize',
  async (request: Request): Promise<Response> => {
    const identity = await resolveEnabledOAuthServer(request);
    if (identity instanceof Response) return identity;

    const validationContext = authorizationRequestContext(request.headers);
    const outcome = await validateAuthorizationRequest(
      new URL(request.url).searchParams,
      identity,
      { ...validationContext, signal: request.signal },
    );

    if (!outcome.ok && outcome.delivery === 'redirect') {
      return redirectResponse(outcome.location);
    }
    if (!outcome.ok && outcome.delivery === 'unavailable') {
      return new Response('Service temporarily unavailable', {
        status: 429,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Retry-After': String(outcome.retryAfterSeconds),
          'Cache-Control': 'no-store',
        },
      });
    }

    const queryStart = request.url.indexOf('?');
    const originalQuery =
      queryStart < 0 ? '' : request.url.slice(queryStart + 1);
    const consentLocation = `${identity.origin}/account/external-agents/consent?${originalQuery}`;
    return redirectResponse(consentLocation);
  },
);
