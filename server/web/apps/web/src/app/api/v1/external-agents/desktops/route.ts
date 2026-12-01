import { v1Route } from '@/lib/observability/api-route';
import { isMcpRemoteControlEnabledForBrowserUser } from '@/lib/feature-flags/mcp-server';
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
      // Feature-flag evaluation errors are hidden like a disabled surface.
      if (auth === null) return notFoundResponse();
      if (!auth.ok) return auth.response;

      const remoteControlEnabled =
        await isMcpRemoteControlEnabledForBrowserUser(auth.user).catch(
          () => false,
        );
      // Fail closed without exposing whether the remote-control flag failed.
      if (!remoteControlEnabled) return notFoundResponse();

      return externalAgentsJsonResponse(
        await listExternalAgentDesktops(auth.user.id),
      );
    },
  ),
);
