import { v1Route } from '@/lib/observability/api-route';
import { listExternalAgentDesktops } from '@/lib/external-agents/desktops';
import {
  authorizeExternalAgentsRequest,
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
} from '@/lib/external-agents/http';

export const dynamic = 'force-dynamic';

function notFoundResponse(): Response {
  return externalAgentsJsonResponse({ error: 'not_found' }, 404);
}

export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/desktops',
    async (request: Request): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request).catch(
        () => null,
      );
      // Authorization errors are hidden as not found.
      if (auth === null) return notFoundResponse();
      if (!auth.ok) return auth.response;

      return externalAgentsJsonResponse(
        await listExternalAgentDesktops(auth.user.id),
      );
    },
  ),
);
